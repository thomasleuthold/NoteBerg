import { describe, expect, it } from "vitest";
import {
  outlineFileId,
  pageItemFor,
  pageNavigatorItems,
  pagesInOrder,
  pdfFiles,
} from "./pdfPageList.js";

// As pdfManager.importPdf makes them: pageIndex 1-based
const page = (id, fileId, pageIndex, y, height = 100) => ({
  id,
  type: "pdf-page",
  fileId,
  pageIndex,
  x: 0,
  y,
  width: 100,
  height,
});

// Page 1 of file a, page 1 of file b, page 2 of file a, listed out of order
const mixed = [
  page("a2", "a", 2, 200),
  { id: "img", type: "image", y: 50 },
  page("a1", "a", 1, 0),
  page("b1", "b", 1, 100),
];

describe("pagesInOrder", () => {
  it("lists only pages, top to bottom", () => {
    expect(pagesInOrder(mixed).map((p) => p.id)).toEqual(["a1", "b1", "a2"]);
  });

  it("is empty for a note without pages", () => {
    expect(pagesInOrder([{ type: "image", y: 0 }])).toEqual([]);
    expect(pagesInOrder(undefined)).toEqual([]);
  });
});

describe("pageNavigatorItems", () => {
  it("numbers pages by their place in the document, not their page number in the file", () => {
    expect(pageNavigatorItems(mixed)).toEqual([
      { y: 0, label: "Page 1" },
      { y: 100, label: "Page 2" },
      { y: 200, label: "Page 3" },
    ]);
  });

  it("numbers without gaps when a page of the file is not shown", () => {
    const items = [page("a1", "a", 1, 0), page("a3", "a", 3, 100)];
    expect(pageNavigatorItems(items).map((i) => i.label)).toEqual(["Page 1", "Page 2"]);
  });
});

describe("outlineFileId", () => {
  it("is the note's first PDF", () => {
    expect(outlineFileId({ pdfSource: "b" }, mixed)).toBe("b");
  });

  it("falls back to the file of the topmost page for older notes", () => {
    expect(outlineFileId({ pdfSource: null }, mixed)).toBe("a");
  });

  it("is null without pages", () => {
    expect(outlineFileId({}, [])).toBeNull();
  });

  it("passes over a blank page at the top: it has no file", () => {
    const pages = [
      { id: "b", type: "pdf-page", blank: true, fileId: null, y: 0 },
      { id: "p", type: "pdf-page", fileId: "f", pageIndex: 1, y: 800 },
    ];
    expect(outlineFileId({ pdfSource: null }, pages)).toBe("f");
  });
});

describe("pdfFiles", () => {
  it("names the first PDF 'pdf' and the others in the order their first page appears", () => {
    const items = [page("c1", "c", 1, 300), ...mixed];
    expect(pdfFiles({ pdfSource: "a" }, items)).toEqual([
      { id: "pdf", fileId: "a" },
      { id: "pdf-2", fileId: "b" },
      { id: "pdf-3", fileId: "c" },
    ]);
  });

  it("keeps 'pdf' for the note's first PDF even when its pages are not on top", () => {
    expect(pdfFiles({ pdfSource: "b" }, mixed)).toEqual([
      { id: "pdf", fileId: "b" },
      { id: "pdf-2", fileId: "a" },
    ]);
  });

  it("is empty for a note without a PDF", () => {
    expect(pdfFiles({ pdfSource: null }, [{ type: "image", y: 0 }])).toEqual([]);
  });
});

describe("pageItemFor", () => {
  it("finds a page by its file and its page number", () => {
    expect(pageItemFor(mixed, "a", 1)?.id).toBe("a1");
    expect(pageItemFor(mixed, "b", 1)?.id).toBe("b1");
  });

  it("does not take the same page number of another file", () => {
    // Page 2 exists only in file a
    expect(pageItemFor(mixed, "b", 2)).toBeNull();
  });

  it("takes the topmost item when the page is shown twice", () => {
    const twice = [page("late", "a", 1, 500), page("early", "a", 1, 0)];
    expect(pageItemFor(twice, "a", 1)?.id).toBe("early");
  });
});
