/**
 * Page items made by page operations (pdf_pages_design.md §5.2, §6), and the
 * words that report a delete (§4.4).
 */

import { t } from "../../../i18n/index.js";
import { detectFormat, formatSizePt, normalizeFormat } from "../../../modules/pageGeometry.js";
import { generateId } from "../../../modules/storage.js";

/**
 * A blank page (§6): a page item without a source file, its exact size in
 * points, as wide as the content.
 * @param {{size?: string, orientation?: string}} format
 * @param {number} contentWidth
 */
export function blankPageItem(format, contentWidth = 1200) {
  const pageSize = formatSizePt(format);
  return {
    id: generateId(),
    type: "pdf-page",
    blank: true,
    fileId: null,
    pageIndex: null,
    pageSize,
    format: normalizeFormat(format),
    x: 0,
    y: 0,
    width: contentWidth,
    height: (contentWidth * pageSize[1]) / pageSize[0],
  };
}

/**
 * The pages of a PDF as importPdf reads them, made into page items as wide as
 * the content (their own aspect ratio, §3); only the pages chosen.
 * @param {Array<object>} pages - importPdf's pages (pageIndex 1-based, width and height in points)
 * @param {number[]|null} selection - 1-based pages to keep; all when null
 * @param {number} contentWidth
 */
export function pdfPageItems(pages, selection, contentWidth = 1200) {
  const keep = selection ? new Set(selection) : null;
  return pages
    .filter((page) => !keep || keep.has(page.pageIndex))
    .map((page) => ({
      ...page,
      x: 0,
      y: 0,
      width: contentWidth,
      height: page.height * (contentWidth / page.width),
    }));
}

/**
 * The format a blank page inserted next to `page` proposes (§6): the format
 * the page is closest to, or the note's own when there is no page.
 * @param {object|null} page
 * @param {object} [noteFormat]
 */
export function proposedFormat(page, noteFormat) {
  if (page?.format) return normalizeFormat(page.format);
  if (Array.isArray(page?.pageSize)) return detectFormat(page.pageSize);
  if (page?.width > 0 && page?.height > 0) return detectFormat([page.width, page.height]);
  return normalizeFormat(noteFormat);
}

/**
 * What a delete did, in words (§4.4), e.g. "2 pages removed, 1 page kept as a
 * blank page because it has content".
 * @param {{removed: number, blanked: number, kept: number}|undefined} result
 */
export function deleteResultMessage(result) {
  if (!result) return "";
  const parts = [];
  if (result.removed) parts.push(t("canvas.pages.resultRemoved", { count: result.removed }));
  if (result.blanked) parts.push(t("canvas.pages.resultBlanked", { count: result.blanked }));
  if (result.kept) parts.push(t("canvas.pages.resultKept", { count: result.kept }));
  return parts.join(", ");
}
