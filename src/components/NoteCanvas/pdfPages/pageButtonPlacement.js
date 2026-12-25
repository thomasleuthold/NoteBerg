/**
 * Where the floating page button goes (pdf_pages_design.md §5.1). Pure: content
 * and screen coordinates in, a position out, so it is tested at phone and
 * desktop widths and zooms.
 *
 *  - It belongs to the page in view: the page holding the line one third down
 *    the viewport.
 *  - It sits in that page's top-right corner, 10 px in. When the page's top
 *    has scrolled above the viewport it sticks to the viewport's top, and it
 *    slides away with the page's bottom edge.
 *  - It never covers another control: a reserved rectangle it would meet
 *    moves it down below the rectangle; if that leaves the page or the
 *    viewport, it goes left beside the rectangle instead.
 */

export const BUTTON_SIZE = 40;
export const BUTTON_MARGIN = 10;

/**
 * The page in view: the one holding the line a third down the viewport, or
 * the nearest page to that line.
 * @param {Array<{y: number, height: number}>} pages - sorted by y
 * @param {number} viewTop - content y at the viewport's top
 * @param {number} viewHeight - viewport height in content px
 */
export function pageInView(pages, viewTop, viewHeight) {
  if (!pages?.length) return null;
  const line = viewTop + viewHeight / 3;
  // The last page starting at or above the line (binary search: called every
  // scroll frame, on notes of hundreds of pages)
  let lo = 0;
  let hi = pages.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (pages[mid].y <= line) {
      at = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (at === -1) return pages[0]; // above the first page
  const page = pages[at];
  if (line < page.y + page.height) return page;
  // In a gap after it, or below the last page: the nearer of it and the next
  const following = pages[at + 1];
  if (!following) return page;
  return line - (page.y + page.height) <= following.y - line ? page : following;
}

const intersects = (a, b) =>
  a.left < b.right &&
  a.left + BUTTON_SIZE > b.left &&
  a.top < b.bottom &&
  a.top + BUTTON_SIZE > b.top;

/**
 * @param {{x: number, y: number, width: number, height: number}} page - content px
 * @param {{scrollLeft: number, scrollTop: number, zoom: number, offsetX: number,
 *   width: number, height: number}} view - the viewport, screen px
 * @param {Array<{left: number, top: number, right: number, bottom: number}>} [reserved] -
 *   other controls' rectangles, in the same screen px as the viewport
 * @returns {{left: number, top: number}|null} null when the page shows no room for it
 */
export function pageButtonPosition(page, view, reserved = []) {
  if (!page) return null;
  const left = page.x * view.zoom - view.scrollLeft + view.offsetX;
  const top = page.y * view.zoom - view.scrollTop;
  const right = left + page.width * view.zoom;
  const bottom = top + page.height * view.zoom;
  // Within the page and the viewport
  const maxX = Math.min(right, view.width) - BUTTON_MARGIN - BUTTON_SIZE;
  const minX = Math.max(left, 0) + BUTTON_MARGIN;
  if (maxX < minX) return null;
  // A page shown shorter than the button with its margins has no room for it
  // (far zoomed out): not above the page instead
  if (bottom - top < BUTTON_SIZE + 2 * BUTTON_MARGIN) return null;
  // Stuck to the viewport's top while the page's top is above it, riding up
  // with the page's bottom edge when that comes higher
  const pageMaxY = bottom - BUTTON_MARGIN - BUTTON_SIZE;
  const minY = Math.min(Math.max(top, 0) + BUTTON_MARGIN, pageMaxY);
  if (minY + BUTTON_SIZE <= 0 || minY > view.height - BUTTON_MARGIN - BUTTON_SIZE) return null;
  const maxY = Math.min(pageMaxY, view.height - BUTTON_MARGIN - BUTTON_SIZE);

  let pos = { left: maxX, top: minY };
  // Every rectangle in the way moves it (a few rounds: one move can meet another)
  for (let round = 0; round < reserved.length * 2 + 1; round++) {
    const hit = reserved.find((r) => intersects(pos, r));
    if (!hit) return pos;
    const below = hit.bottom + BUTTON_MARGIN;
    if (below <= maxY) {
      pos = { left: pos.left, top: below };
      continue;
    }
    const beside = hit.left - BUTTON_MARGIN - BUTTON_SIZE;
    if (beside >= minX) {
      pos = { left: beside, top: pos.top };
      continue;
    }
    return null;
  }
  return reserved.some((r) => intersects(pos, r)) ? null : pos;
}
