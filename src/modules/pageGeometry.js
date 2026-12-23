/**
 * Virtual page geometry.
 *
 * A note is one continuous scroll, but it is divided into A4-sized pages for
 * export, for the dashed page-break lines drawn on the canvas, and for
 * recognition. Those three must agree: a user who avoids writing across a
 * visible page break expects that to mean something, and it only does if every
 * consumer computes the boundary the same way.
 *
 * Previously each place derived it independently from the same magic numbers,
 * so a change in one would silently desynchronise the others.
 */

/** A4 dimensions in PDF points. */
export const A4_WIDTH_PT = 595.28;
export const A4_HEIGHT_PT = 841.89;

/** Page sizes in PDF points, portrait (pdf_pages_design.md §6, §8). */
export const PAGE_SIZES_PT = Object.freeze({
  a4: Object.freeze([A4_WIDTH_PT, A4_HEIGHT_PT]),
  letter: Object.freeze([612, 792]),
});

/**
 * A page's size in points when the page does not say (its own size unknown):
 * A4 wide, with the item's proportions (pdf_pages_design.md §6); A4 portrait
 * without them.
 * @param {{width?: number, height?: number}} item - the page item (content px)
 * @returns {[number, number]}
 */
export function fallbackPageSizePt(item) {
  return [A4_WIDTH_PT, item?.width > 0 ? (A4_WIDTH_PT * item.height) / item.width : A4_HEIGHT_PT];
}

/** A4 portrait: what a note without a `pageFormat` uses. */
export const DEFAULT_PAGE_FORMAT = Object.freeze({ size: "a4", orientation: "portrait" });

/**
 * A page format, valid: an unknown size is A4, an unknown orientation portrait.
 * @param {{size?: string, orientation?: string}|null|undefined} format
 * @returns {{size: "a4"|"letter", orientation: "portrait"|"landscape"}}
 */
export function normalizeFormat(format) {
  const size = format?.size === "letter" ? "letter" : "a4";
  const orientation = format?.orientation === "landscape" ? "landscape" : "portrait";
  return { size, orientation };
}

/**
 * A format's page size in points, [width, height].
 * @param {{size?: string, orientation?: string}} [format] - A4 portrait by default
 * @returns {[number, number]}
 */
export function formatSizePt(format) {
  const { size, orientation } = normalizeFormat(format);
  const [w, h] = PAGE_SIZES_PT[size];
  return orientation === "landscape" ? [h, w] : [w, h];
}

/**
 * The format a page of this size in points is closest to, by aspect ratio:
 * what a blank page inserted next to it proposes (DESIGN §6).
 * @param {[number, number]} sizePt
 * @returns {{size: "a4"|"letter", orientation: "portrait"|"landscape"}}
 */
export function detectFormat([width, height]) {
  const orientation = width > height ? "landscape" : "portrait";
  const ratio = Math.max(width, height) / Math.min(width, height);
  const ratioOf = ([w, h]) => h / w;
  const size =
    Math.abs(ratio - ratioOf(PAGE_SIZES_PT.letter)) < Math.abs(ratio - ratioOf(PAGE_SIZES_PT.a4))
      ? "letter"
      : "a4";
  return { size, orientation };
}

/**
 * Height of one virtual page in content pixels.
 *
 * The note's content width maps to the page's width, so the page height
 * follows from the format's aspect ratio: a page is as tall, relative to the
 * note's width, as the page is tall relative to its own.
 *
 * @param {number} contentWidth - note content width in px (NoteCanvas maxContentWidth)
 * @param {{size?: string, orientation?: string}} [format] - the note's
 *   `pageFormat`; A4 portrait by default
 * @returns {number} page height in content px
 */
export function pageHeight(contentWidth, format) {
  const [w, h] = formatSizePt(format);
  return h / (w / contentWidth);
}

/**
 * Every virtual page overlapping a content-space Y range.
 *
 * Used to split a note into page-aligned images: recognition renders one image
 * per page so a word never straddles two images, which is what the page-break
 * lines promise the user.
 *
 * @param {number} minY - top of the range
 * @param {number} maxY - bottom of the range
 * @param {number} contentWidth
 * @param {{size?: string, orientation?: string}} [format] - A4 portrait by default
 * @returns {Array<{index: number, top: number, bottom: number}>}
 */
export function pagesInRange(minY, maxY, contentWidth, format) {
  const height = pageHeight(contentWidth, format);
  if (!(height > 0) || !(maxY > minY)) return [];

  // Pages are not clamped at zero. Content can sit above the origin — undoing an
  // "insert space" shift moves strokes up with no clamp — and clamping here
  // dropped that ink from every page, so recognition rendered a blank image and
  // reported no handwriting. A negative index is a page above the origin, which
  // is exactly what such a note has.
  const first = Math.floor(minY / height);
  const last = Math.floor(Math.max(minY, maxY - 1e-6) / height);

  const pages = [];
  for (let i = first; i <= last; i++) {
    pages.push({ index: i, top: i * height, bottom: (i + 1) * height });
  }
  return pages;
}

/**
 * Compute the position and size to fit an image (preserving its aspect ratio
 * and rotation) onto the page it is mainly on, starting at relative (0, 0) of
 * that page and filling its width or height. The pages are the note's own page
 * items when it has any (the nearest one for an image beside them all), else
 * its virtual pages.
 *
 * @param {{ x: number, y: number, width: number, height: number, rotation?: number }} item
 * @param {number} contentWidth - note content width in px (NoteCanvas maxContentWidth)
 * @param {object} [options]
 * @param {{size?: string, orientation?: string}} [options.format] - of the
 *   virtual pages; A4 portrait by default
 * @param {Array<{y: number, height: number}>} [options.pageItems] - the note's
 *   page items, top to bottom
 * @returns {{ x: number, y: number, width: number, height: number, rotation: number, pageIndex: number, pageTop: number, pageBottom: number } | null}
 */
export function fitRectToPage(item, contentWidth, { format, pageItems = [] } = {}) {
  if (!item || !(contentWidth > 0) || !(item.width > 0) || !(item.height > 0)) return null;

  const rotation = item.rotation || 0;
  const rad = (rotation * Math.PI) / 180;
  const cosA = Math.abs(Math.cos(rad));
  const sinA = Math.abs(Math.sin(rad));

  const bboxW = item.width * cosA + item.height * sinA;
  const bboxH = item.width * sinA + item.height * cosA;
  const cy = item.y + item.height / 2;
  const minY = cy - bboxH / 2;
  const maxY = cy + bboxH / 2;

  // An image above the origin goes onto the first virtual page
  const pages =
    pageItems.length > 0
      ? pageItems.map((p, index) => ({ index, top: p.y, bottom: p.y + p.height }))
      : pagesInRange(Math.max(0, minY), Math.max(1, maxY), contentWidth, format);

  // Negative for a page the image does not touch: the nearest is the largest
  const overlap = (page) => Math.min(maxY, page.bottom) - Math.max(minY, page.top);
  const page = pages.reduce((best, p) => (overlap(p) > overlap(best) + 1e-9 ? p : best));

  const scale = Math.min(contentWidth / bboxW, (page.bottom - page.top) / bboxH);
  const width = item.width * scale;
  const height = item.height * scale;

  return {
    x: (bboxW * scale - width) / 2,
    y: page.top + (bboxH * scale - height) / 2,
    width,
    height,
    rotation,
    pageIndex: page.index,
    pageTop: page.top,
    pageBottom: page.bottom,
  };
}
