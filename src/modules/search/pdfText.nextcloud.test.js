import { expect, it, vi } from "vitest";

const openDB = vi.hoisted(() => vi.fn());
vi.mock("idb", () => ({ openDB }));
vi.mock("../pdfManager.js", () => ({
  withPdfDocument: async (_id, use) =>
    use({
      numPages: 1,
      getPage: async () => ({ getTextContent: async () => ({ items: [{ str: "hello" }] }) }),
    }),
}));

import { clearPdfText, completeFiles, readPdfText } from "./pdfText.js";

// The Nextcloud app leaves no text of the user's PDFs in the browser (DESIGN D7)
it("reads a PDF without opening a database", async () => {
  expect(await readPdfText("a")).toEqual({ pages: ["hello"], complete: true });
  expect(await completeFiles()).toEqual(new Set());
  await clearPdfText();
  expect(openDB).not.toHaveBeenCalled();
});
