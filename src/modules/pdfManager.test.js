/**
 * src/modules/pdfManager.test.js
 * Covers the real logic in pdfManager.js: vertical page-stack layout math,
 * document-proxy caching (incl. eviction on failure), outline flattening
 * with named-destination resolution, and text-extraction error fallback.
 * pdfjs-dist itself is mocked — we're testing our orchestration, not the
 * PDF parser.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function makePage(width, height, overrides = {}) {
  return {
    getViewport: vi.fn(() => ({ width, height })),
    getTextContent: vi.fn().mockResolvedValue({ items: [] }),
    ...overrides,
  };
}

function makePdfDocument({ numPages = 1, pages = [], outline = null, destinations = {} } = {}) {
  const pageMap = new Map(pages.map((p, i) => [i + 1, p]));
  return {
    numPages,
    getPage: vi.fn((i) => Promise.resolve(pageMap.get(i) ?? makePage(100, 100))),
    getOutline: vi.fn().mockResolvedValue(outline),
    getDestination: vi.fn((name) => Promise.resolve(destinations[name] ?? null)),
    getPageIndex: vi.fn((ref) => Promise.resolve(ref?.pageIndex ?? 0)),
  };
}

const getDocument = vi.fn();
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: (...args) => getDocument(...args),
}));

const generateId = vi.fn();
const getFile = vi.fn();
const saveFile = vi.fn();
vi.mock("./storage.js", () => ({
  generateId: (...args) => generateId(...args),
  getFile: (...args) => getFile(...args),
  saveFile: (...args) => saveFile(...args),
}));

let pdfManager;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  URL.createObjectURL = vi.fn(() => "blob:mock");
  let idCounter = 0;
  generateId.mockImplementation(() => `id-${++idCounter}`);
  pdfManager = await import("./pdfManager.js");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("importPdf", () => {
  it("saves the file, builds a vertical page stack, and reports progress", async () => {
    const file = { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) };
    saveFile.mockResolvedValue("file-1");
    const pdfDoc = makePdfDocument({
      numPages: 2,
      pages: [makePage(600, 800), makePage(600, 400)],
    });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    const onProgress = vi.fn();
    const result = await pdfManager.importPdf(file, onProgress);

    expect(result.fileId).toBe("file-1");
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]).toMatchObject({ pageIndex: 1, x: 0, y: 0, width: 600, height: 800 });
    expect(result.pages[1]).toMatchObject({ pageIndex: 2, x: 0, y: 800, width: 600, height: 400 });
    expect(result.totalHeight).toBe(1200);
    expect(onProgress).toHaveBeenCalledWith("upload", 1, 1);
    expect(onProgress).toHaveBeenCalledWith("pages", 1, 2);
    expect(onProgress).toHaveBeenCalledWith("pages", 2, 2);
  });

  it("assigns each page a unique id and type pdf-page", async () => {
    const file = { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) };
    saveFile.mockResolvedValue("file-1");
    const pdfDoc = makePdfDocument({
      numPages: 2,
      pages: [makePage(100, 100), makePage(100, 100)],
    });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    const result = await pdfManager.importPdf(file);
    expect(result.pages[0].id).not.toBe(result.pages[1].id);
    expect(result.pages.every((p) => p.type === "pdf-page")).toBe(true);
  });
});

describe("loadPdfPage / document caching", () => {
  it("loads a page via a cached document proxy fetched from storage", async () => {
    const blob = { arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) };
    getFile.mockResolvedValue(blob);
    const page = makePage(100, 100);
    const pdfDoc = makePdfDocument({ numPages: 1, pages: [page] });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    const result = await pdfManager.loadPdfPage("file-1", 1);
    expect(result).toBe(page);
  });

  it("reuses the cached document on a second call instead of refetching", async () => {
    getFile.mockResolvedValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
    const pdfDoc = makePdfDocument({ numPages: 1, pages: [makePage(100, 100)] });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    await pdfManager.loadPdfPage("file-1", 1);
    await pdfManager.loadPdfPage("file-1", 1);

    expect(getFile).toHaveBeenCalledTimes(1);
    expect(getDocument).toHaveBeenCalledTimes(1);
  });

  it("throws when the underlying file is missing from storage", async () => {
    getFile.mockResolvedValue(null);
    await expect(pdfManager.loadPdfPage("missing-file", 1)).rejects.toThrow(
      "PDF file not found: missing-file",
    );
  });

  it("evicts a failed load from the cache so a retry can succeed", async () => {
    getFile.mockResolvedValueOnce(null); // first call fails
    await expect(pdfManager.loadPdfPage("file-1", 1)).rejects.toThrow();

    // Let the rejection's .catch() handler (which evicts the cache entry) run.
    await new Promise((resolve) => setTimeout(resolve, 0));

    getFile.mockResolvedValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
    const pdfDoc = makePdfDocument({ numPages: 1, pages: [makePage(100, 100)] });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    const page = await pdfManager.loadPdfPage("file-1", 1);
    expect(page).toBeDefined();
    expect(getFile).toHaveBeenCalledTimes(2);
  });
});

describe("getPdfOutline", () => {
  beforeEach(() => {
    getFile.mockResolvedValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
  });

  it("returns an empty array when the PDF has no outline", async () => {
    const pdfDoc = makePdfDocument({ outline: [] });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });
    expect(await pdfManager.getPdfOutline("file-1")).toEqual([]);
  });

  it("flattens a nested outline with array destinations", async () => {
    const outline = [
      {
        title: "Chapter 1",
        dest: [{ pageIndex: 0 }, { name: "XYZ" }, 0, 700, 0],
        items: [{ title: "Section 1.1", dest: [{ pageIndex: 1 }, { name: "XYZ" }, 0, 500, 0] }],
      },
    ];
    const pdfDoc = makePdfDocument({ outline });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    const result = await pdfManager.getPdfOutline("file-1");

    expect(result).toEqual([
      { title: "Chapter 1", pageIndex: 1, destY: 700 },
      { title: "Section 1.1", pageIndex: 2, destY: 500 },
    ]);
  });

  it("resolves named (string) destinations before flattening", async () => {
    const outline = [{ title: "Named", dest: "namedDest" }];
    const pdfDoc = makePdfDocument({
      outline,
      destinations: { namedDest: [{ pageIndex: 3 }, { name: "XYZ" }, 0, null, 0] },
    });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    const result = await pdfManager.getPdfOutline("file-1");
    expect(result).toEqual([{ title: "Named", pageIndex: 4, destY: null }]);
  });

  it("skips items whose destination cannot be resolved", async () => {
    const outline = [{ title: "Broken", dest: "missingDest" }];
    const pdfDoc = makePdfDocument({ outline, destinations: {} });
    getDocument.mockReturnValue({ promise: Promise.resolve(pdfDoc) });

    expect(await pdfManager.getPdfOutline("file-1")).toEqual([]);
  });

  it("returns an empty array instead of throwing when outline extraction fails", async () => {
    getDocument.mockReturnValue({ promise: Promise.reject(new Error("corrupt pdf")) });
    expect(await pdfManager.getPdfOutline("file-1")).toEqual([]);
  });
});

describe("document cache bound", () => {
  beforeEach(() => {
    getFile.mockResolvedValue({ arrayBuffer: vi.fn().mockResolvedValue(new ArrayBuffer(8)) });
  });

  /** A fresh document per getDocument call, so each file's proxy can be told apart. */
  function serveFreshDocuments() {
    const docs = [];
    getDocument.mockImplementation(() => {
      const doc = { ...makePdfDocument(), destroy: vi.fn().mockResolvedValue(undefined) };
      docs.push(doc);
      return { promise: Promise.resolve(doc) };
    });
    return docs;
  }

  it("keeps at most MAX_CACHED_DOCUMENTS, evicting the least recently used", async () => {
    serveFreshDocuments();
    const max = pdfManager.MAX_CACHED_DOCUMENTS;
    for (let i = 0; i <= max; i++) await pdfManager.loadPdfPage(`f${i}`, 1);
    expect(pdfManager._cachedDocumentIds()).toEqual(
      Array.from({ length: max }, (_, i) => `f${i + 1}`),
    );
  });

  it("treats a use as recent, so the document on screen is not the one evicted", async () => {
    serveFreshDocuments();
    const max = pdfManager.MAX_CACHED_DOCUMENTS;
    for (let i = 0; i < max; i++) await pdfManager.loadPdfPage(`f${i}`, 1);
    await pdfManager.loadPdfPage("f0", 2); // the open note keeps rendering f0
    await pdfManager.loadPdfPage("new", 1);
    expect(pdfManager._cachedDocumentIds()).toContain("f0");
    expect(pdfManager._cachedDocumentIds()).not.toContain("f1");
  });

  it("destroys an evicted document only after the grace period", async () => {
    vi.useFakeTimers();
    try {
      const docs = serveFreshDocuments();
      const max = pdfManager.MAX_CACHED_DOCUMENTS;
      for (let i = 0; i <= max; i++) await pdfManager.loadPdfPage(`f${i}`, 1);
      expect(docs[0].destroy).not.toHaveBeenCalled(); // a render may still use its page
      await vi.advanceTimersByTimeAsync(30_000);
      expect(docs[0].destroy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes an evicted document back when it is requested within the grace period", async () => {
    vi.useFakeTimers();
    try {
      const docs = serveFreshDocuments();
      const max = pdfManager.MAX_CACHED_DOCUMENTS;
      for (let i = 0; i <= max; i++) await pdfManager.loadPdfPage(`f${i}`, 1);
      await pdfManager.loadPdfPage("f0", 1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(docs[0].destroy).not.toHaveBeenCalled();
      expect(getDocument).toHaveBeenCalledTimes(max + 1); // f0 not parsed again
    } finally {
      vi.useRealTimers();
    }
  });

  it("withPdfDocument uses a private document: not cached, destroyed afterwards", async () => {
    const docs = serveFreshDocuments();
    const seen = await pdfManager.withPdfDocument("searched", async (doc, shared) => {
      expect(shared).toBe(false);
      expect(doc.destroy).not.toHaveBeenCalled();
      return doc;
    });
    expect(seen).toBe(docs[0]);
    expect(pdfManager._cachedDocumentIds()).not.toContain("searched");
    expect(docs[0].destroy).toHaveBeenCalledTimes(1);
  });

  it("withPdfDocument destroys a private document when its user fails", async () => {
    const docs = serveFreshDocuments();
    const failing = pdfManager.withPdfDocument("searched", async () => {
      throw new Error("stopped");
    });
    await expect(failing).rejects.toThrow("stopped");
    expect(docs[0].destroy).toHaveBeenCalledTimes(1);
  });

  it("withPdfDocument uses the cached document when one is open, leaving it open", async () => {
    const docs = serveFreshDocuments();
    await pdfManager.loadPdfPage("open", 1);
    await pdfManager.withPdfDocument("open", async (_doc, shared) => expect(shared).toBe(true));
    expect(getDocument).toHaveBeenCalledTimes(1);
    expect(docs[0].destroy).not.toHaveBeenCalled();
    expect(pdfManager._cachedDocumentIds()).toEqual(["open"]);
  });

  it("withPdfDocument keeps a cached document alive while it reads, even once evicted", async () => {
    vi.useFakeTimers();
    try {
      const docs = serveFreshDocuments();
      const max = pdfManager.MAX_CACHED_DOCUMENTS;
      await pdfManager.loadPdfPage("long", 1);
      let finish;
      const reading = pdfManager.withPdfDocument("long", async (doc, shared) => {
        expect(shared).toBe(true);
        await new Promise((resolve) => {
          finish = resolve;
        });
        return doc.getPage(2); // still usable at the end
      });
      // Other PDFs are opened meanwhile: "long" is evicted, and its grace period passes
      for (let i = 0; i < max; i++) await pdfManager.loadPdfPage(`other${i}`, 1);
      expect(pdfManager._cachedDocumentIds()).not.toContain("long");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(docs[0].destroy).not.toHaveBeenCalled();

      finish();
      await reading;
      expect(docs[0].destroy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("withPdfDocument leaves a document cached again after eviction to the cache", async () => {
    vi.useFakeTimers();
    try {
      const docs = serveFreshDocuments();
      const max = pdfManager.MAX_CACHED_DOCUMENTS;
      await pdfManager.loadPdfPage("back", 1);
      let finish;
      const reading = pdfManager.withPdfDocument("back", async () => {
        await new Promise((resolve) => {
          finish = resolve;
        });
      });
      for (let i = 0; i < max; i++) await pdfManager.loadPdfPage(`more${i}`, 1);
      await pdfManager.loadPdfPage("back", 1); // shown again within the grace period
      await vi.advanceTimersByTimeAsync(60_000);
      finish();
      await reading;
      expect(docs[0].destroy).not.toHaveBeenCalled();
      expect(pdfManager._cachedDocumentIds()).toContain("back");
    } finally {
      vi.useRealTimers();
    }
  });
});
