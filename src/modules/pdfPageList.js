/**
 * A note's PDF pages as a list (pdf_pages_design.md §3, §6): page items can come
 * from several source files, in any order, so a page is identified by its
 * file and its page number in that file (`pageIndex`, 1-based as
 * pdfManager.importPdf numbers them), and its place in the document is its
 * position (`y`), never its `pageIndex`.
 *
 * Pure: no DOM, no storage.
 */

const isPage = (item) => item?.type === "pdf-page";

/** The note's page items in document order (top to bottom). */
export function pagesInOrder(items) {
  return (items ?? []).filter(isPage).sort((a, b) => a.y - b.y);
}

/** Navigator entries: each page numbered by its place in the document. */
export function pageNavigatorItems(items) {
  return pagesInOrder(items).map((page, i) => ({ y: page.y, label: `Page ${i + 1}` }));
}

/** The file of the topmost page that has one (a blank page has none), or null. */
export function firstPageFileId(items) {
  return pagesInOrder(items).find((p) => p.fileId && !p.blank)?.fileId ?? null;
}

/**
 * The file whose outline the navigator shows: the note's first PDF
 * (`pdfSource`, or the file of the topmost page that has one, for notes
 * without it). Only one outline is shown until a use for more appears
 * (pdf_pages_design.md §3).
 */
export function outlineFileId(note, items) {
  return note?.pdfSource || firstPageFileId(items);
}

/**
 * The note's PDF files, each once, with a stable attachment id: the first PDF
 * (outlineFileId) is "pdf", as before notes could hold several; the others
 * follow in the order their first page appears, as "pdf-2", "pdf-3", ...
 * @returns {Array<{id: string, fileId: string}>}
 */
export function pdfFiles(note, items) {
  const ids = [];
  const add = (fileId) => {
    if (fileId && !ids.includes(fileId)) ids.push(fileId);
  };
  add(outlineFileId(note, items));
  for (const page of pagesInOrder(items)) add(page.fileId);
  return ids.map((fileId, i) => ({ id: i === 0 ? "pdf" : `pdf-${i + 1}`, fileId }));
}

/**
 * The page item showing page `pageIndex` of file `fileId`: the topmost one
 * if it is shown more than once, null if the note does not show it.
 */
export function pageItemFor(items, fileId, pageIndex) {
  return (
    pagesInOrder(items).find((page) => page.fileId === fileId && page.pageIndex === pageIndex) ??
    null
  );
}
