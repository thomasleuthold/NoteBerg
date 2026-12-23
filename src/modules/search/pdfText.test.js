/**
 * src/modules/search/pdfText.test.js
 * The stored text of PDFs: read once, kept in blocks of pages (documentation/search_design.md).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryIdb } from "../__fixtures__/memoryIdb.js";

const env = vi.hoisted(() => ({ idb: null, key: null, encrypt: false, files: new Map() }));
vi.mock("idb", () => ({ openDB: (...args) => env.idb.openDB(...args) }));
vi.mock("../storage.js", () => ({ isLocalEncryptionEnabled: async () => env.encrypt }));
vi.mock("../masterPassword.js", () => ({
  isAppUnlocked: () => env.key !== null,
  getEncryptionKey: () => {
    if (!env.key) throw new Error("App is locked");
    return env.key;
  },
}));
// A PDF is a list of page texts; an Error in it is a page that cannot be read
vi.mock("../pdfManager.js", () => ({
  withPdfDocument: async (fileId, use) => {
    env.opened.push(fileId);
    const pages = env.files.get(fileId);
    if (!pages) throw new Error("not a PDF");
    return use({
      numPages: pages.length,
      getPage: async (n) => {
        env.read.push(n);
        const text = pages[n - 1];
        if (text instanceof Error) throw text;
        return { getTextContent: async () => ({ items: text.split(" ").map((str) => ({ str })) }) };
      },
    });
  },
}));

let pdfText;
const pages = (n) => Array.from({ length: n }, (_, i) => `text of page ${i + 1}`);
const blocks = () => env.idb.rows("NoteBergPdfText", "blocks");

beforeEach(async () => {
  Object.assign(env, { idb: createMemoryIdb(), key: null, encrypt: false, opened: [], read: [] });
  env.files.clear();
  vi.resetModules();
  pdfText = await import("./pdfText.js");
});

describe("readPdfText", () => {
  it("reads every page the first time and none the second time", async () => {
    env.files.set("a", pages(3));
    const first = await pdfText.readPdfText("a");
    expect(first).toEqual({ pages: pages(3), complete: true });
    expect(env.read).toEqual([1, 2, 3]);

    expect(await pdfText.readPdfText("a")).toEqual(first);
    expect(env.read).toHaveLength(3);
    expect(env.opened).toEqual(["a"]);
  });

  it.each([
    [49, 1],
    [50, 1],
    [51, 2],
  ])("keeps %i pages in %i block(s)", async (count, expected) => {
    env.files.set("a", pages(count));
    await pdfText.readPdfText("a");
    expect(blocks()).toHaveLength(expected);
    expect((await pdfText.readPdfText("a")).pages).toEqual(pages(count));
  });

  it("continues at the block where it was stopped", async () => {
    env.files.set("a", pages(130));
    const stop = new AbortController();
    const onPage = (page) => page === 120 && stop.abort();
    await expect(pdfText.readPdfText("a", { signal: stop.signal, onPage })).rejects.toThrow();
    expect(env.read.at(-1)).toBe(120);

    env.read.length = 0;
    expect((await pdfText.readPdfText("a")).pages).toEqual(pages(130));
    expect(env.read[0]).toBe(101);
    expect(env.read).toHaveLength(30);
  });

  it("remembers a page without text, as in a scan", async () => {
    env.files.set("a", ["", "words"]);
    await pdfText.readPdfText("a");
    expect(await pdfText.readPdfText("a")).toEqual({ pages: ["", "words"], complete: true });
    expect(env.read).toHaveLength(2);
  });

  it("does not take a page that failed for an empty one: it is read again", async () => {
    env.files.set("a", ["one", new Error("damaged"), "three"]);
    expect(await pdfText.readPdfText("a")).toEqual({
      pages: ["one", "", "three"],
      complete: false,
    });
    env.files.set("a", ["one", "two", "three"]);
    expect((await pdfText.readPdfText("a")).pages).toEqual(["one", "two", "three"]);
  });

  it("stores nothing for a file that cannot be opened", async () => {
    await expect(pdfText.readPdfText("broken")).rejects.toThrow("not a PDF");
    expect(blocks()).toEqual([]);
  });

  it("waits before each page when asked to, and tells which page was read", async () => {
    env.files.set("a", pages(2));
    const steps = [];
    await pdfText.readPdfText("a", {
      beforePage: async () => steps.push("wait"),
      onPage: (page, count) => steps.push(`${page}/${count}`),
    });
    expect(steps).toEqual(["wait", "1/2", "wait", "2/2"]);
  });

  it("still returns the text when it cannot be stored", async () => {
    env.files.set("a", pages(2));
    env.idb.onWrite = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    expect((await pdfText.readPdfText("a")).pages).toEqual(pages(2));
    expect(pdfText.canStorePdfText()).toBe(false);
  });

  it("still returns the text when there is no database", async () => {
    env.files.set("a", pages(2));
    env.idb.openDB = async () => {
      throw new Error("private window");
    };
    expect((await pdfText.readPdfText("a")).pages).toEqual(pages(2));
  });
});

describe("with local encryption", () => {
  const newKey = () =>
    crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const raw = () =>
    blocks()
      .map((block) => JSON.stringify(block.pages ?? "") + new TextDecoder().decode(block.sealed))
      .join();

  beforeEach(async () => {
    env.key = await newKey();
    env.encrypt = true;
    env.files.set("a", ["secret words"]);
  });

  it("keeps the text encrypted and reads it back", async () => {
    await pdfText.readPdfText("a");
    expect(blocks()).toHaveLength(1);
    expect(raw()).not.toContain("secret");
    expect((await pdfText.readPdfText("a")).pages).toEqual(["secret words"]);
    expect(env.read).toHaveLength(1);
  });

  it("stores nothing while the app is locked", async () => {
    env.key = null;
    expect((await pdfText.readPdfText("a")).pages).toEqual(["secret words"]);
    expect(blocks()).toEqual([]);
  });

  it("replaces text that is in the wrong form or cannot be read", async () => {
    env.encrypt = false;
    await pdfText.readPdfText("a");
    expect(raw()).toContain("secret");

    env.encrypt = true;
    await pdfText.readPdfText("a");
    expect(raw()).not.toContain("secret");

    env.key = await newKey();
    expect((await pdfText.readPdfText("a")).pages).toEqual(["secret words"]);
    expect(env.read).toHaveLength(3);
    expect(blocks()).toHaveLength(1);
  });
});

describe("the store as a whole", () => {
  it("knows which files are complete without reading their text", async () => {
    env.files.set("a", pages(60));
    env.files.set("b", pages(60));
    await pdfText.readPdfText("a");
    const stop = new AbortController();
    const onPage = (page) => page === 55 && stop.abort();
    await pdfText.readPdfText("b", { signal: stop.signal, onPage }).catch(() => {});
    expect(await pdfText.completeFiles()).toEqual(new Set(["a"]));
  });

  it("drops the text of files that are gone", async () => {
    env.files.set("a", pages(60));
    env.files.set("b", pages(2));
    await pdfText.readPdfText("a");
    await pdfText.readPdfText("b");
    await pdfText.keepOnly(["b"]);
    expect(blocks().map((block) => block.fileId)).toEqual(["b"]);
  });

  it("can be emptied", async () => {
    env.files.set("a", pages(2));
    await pdfText.readPdfText("a");
    await pdfText.clearPdfText();
    expect(blocks()).toEqual([]);
  });
});
