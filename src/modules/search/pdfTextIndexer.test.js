/**
 * src/modules/search/pdfTextIndexer.test.js
 * Reading the text of stored PDFs ahead of the first search, in the background.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({}));
vi.mock("../storage.js", () => ({ listPdfFileIds: async () => [...env.files] }));
vi.mock("./pdfText.js", () => ({
  canStorePdfText: () => env.canStore,
  completeFiles: async () => new Set(env.complete),
  keepOnly: async (ids) => void env.kept.push([...ids]),
  readPdfText: vi.fn(async (id, options) => env.readFile(id, options)),
}));

let indexer;
let readPdfText;
const readIds = () => readPdfText.mock.calls.map(([id]) => id);
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  Object.assign(env, { files: [], complete: [], kept: [], canStore: true });
  env.readFile = async (id) => {
    env.complete.push(id);
    return { pages: [], complete: true };
  };
  indexer = await import("./pdfTextIndexer.js");
  ({ readPdfText } = await import("./pdfText.js"));
  readPdfText.mockClear();
});
afterEach(() => {
  indexer._stopForTest();
  vi.useRealTimers();
});

describe("the PDF text indexer", () => {
  it("reads at start what is not complete, and drops the text of deleted files", async () => {
    env.files = ["a", "b", "c"];
    env.complete = ["b", "gone"];
    indexer.startPdfTextIndexer();
    await settle();
    expect(readIds()).toEqual(["a", "c"]);
    expect(env.kept[0]).toEqual(["a", "b", "c"]);
  });

  it("reads a PDF stored later", async () => {
    indexer.startPdfTextIndexer();
    await settle();
    env.files.push("new");
    window.dispatchEvent(new CustomEvent("pdfstored", { detail: { fileId: "new" } }));
    await settle();
    expect(readIds()).toEqual(["new"]);
  });

  it("also picks up a PDF stored while it is reading, one file at a time", async () => {
    env.files = ["a"];
    let finish;
    env.readFile = (id) =>
      new Promise((resolve) => {
        finish = () => {
          env.complete.push(id);
          resolve({ complete: true });
        };
      });
    indexer.startPdfTextIndexer();
    await settle();
    env.files.push("new");
    window.dispatchEvent(new CustomEvent("pdfstored"));
    await settle();
    expect(readIds()).toEqual(["a"]);
    finish();
    await settle();
    expect(readIds()).toEqual(["a", "new"]);
  });

  it("goes on after a PDF that cannot be read, and does not try it again and again", async () => {
    env.files = ["broken", "damaged page", "ok"];
    env.readFile = async (id) => {
      if (id === "broken") throw new Error("not a PDF");
      if (id === "ok") env.complete.push(id);
      return { complete: id === "ok" };
    };
    indexer.startPdfTextIndexer();
    await settle();
    window.dispatchEvent(new CustomEvent("pdfstored"));
    await settle();
    expect(readIds()).toEqual(["broken", "damaged page", "ok"]);
  });

  it("stops when the text cannot be stored", async () => {
    env.files = ["a", "b"];
    env.readFile = async () => {
      env.canStore = false;
      return { complete: true };
    };
    indexer.startPdfTextIndexer();
    await settle();
    expect(readIds()).toEqual(["a"]);
  });

  it("gives way to a search and continues after it", async () => {
    env.files = ["a"];
    let signal;
    env.readFile = (_id, options) => {
      signal = options.signal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    };
    indexer.startPdfTextIndexer();
    await settle();

    const releaseFirst = indexer.holdPdfTextIndexer();
    const releaseSecond = indexer.holdPdfTextIndexer();
    expect(signal.aborted).toBe(true);
    window.dispatchEvent(new CustomEvent("pdfstored"));
    releaseFirst();
    releaseFirst(); // releasing twice does not count twice
    await settle();
    expect(readIds()).toEqual(["a"]);

    releaseSecond();
    await settle();
    expect(readIds()).toEqual(["a", "a"]);
  });

  it("does not start by being released when it was never started", async () => {
    env.files = ["a"];
    indexer.holdPdfTextIndexer()();
    await settle();
    expect(readIds()).toEqual([]);
  });

  describe("while the pen is in use", () => {
    let pageRead;
    const pointer = (type, buttons) =>
      window.dispatchEvent(Object.assign(new Event(type), { buttons }));
    const nextPage = () => {
      pageRead = false;
      readPdfText.mock.calls[0][1].beforePage().then(() => {
        pageRead = true;
      });
    };

    beforeEach(async () => {
      env.files = ["a"];
      indexer.startPdfTextIndexer();
      await settle();
    });

    it("reads on at once when nobody draws", async () => {
      pointer("pointermove", 0); // a mouse passing over the window
      nextPage();
      await settle();
      expect(pageRead).toBe(true);
    });

    it("starts no page during a stroke nor for 2 s after it", async () => {
      pointer("pointerdown", 1);
      nextPage();
      await vi.advanceTimersByTimeAsync(1500);
      pointer("pointermove", 1);
      await vi.advanceTimersByTimeAsync(1500);
      pointer("pointerup", 0);
      await vi.advanceTimersByTimeAsync(1900);
      expect(pageRead).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(pageRead).toBe(true);
    });
  });
});
