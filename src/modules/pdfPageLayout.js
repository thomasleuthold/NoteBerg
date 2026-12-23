/**
 * The page layout primitive (pdf_pages_design.md §4): every page operation
 * (delete, insert from a PDF, insert blank pages, the undo of each) is a change
 * of the page list, and this planner turns one into moves of the content.
 *
 * Pure: no DOM, no storage, no clock.
 *
 * Rules:
 *  - Pages keep their order (D3): an operation removes pages, or puts new ones
 *    in. A page blanked in place keeps its id, so it is in both lists.
 *  - Content belongs to the page whose old range [y0, y1) holds its top (D10)
 *    and moves by that page's newY - oldY. Content at or below the end of the
 *    last page moves by the change of the end; content above the first page
 *    stays.
 *  - Only empty pages may be removed: a plan that removes a page holding
 *    content is rejected (D4).
 *  - The change is recorded as line shifts (DESIGN §9), one per contiguous run
 *    of pages: removals bottom run first (each run's line is then still where
 *    it was when the merge replays it), insertions top run first (each line is
 *    in the coordinates the previous records leave).
 *  - What the planner leaves in place although replaying the records would
 *    move it is reported (`touch`), so the caller stamps it and the merge does
 *    not move it (R5).
 */

import { EPSILON } from "./shiftTransform.js";

/**
 * How far above a page boundary its line is recorded. The merge (and old
 * clients) move what lies below a line, strictly; content whose top is on a
 * boundary is on the page that starts there (D10) and must move with it, so
 * the line sits just above. Smaller than anything drawn, larger than the
 * merge's tolerance (shiftTransform EPSILON).
 */
export const LINE_ABOVE_BOUNDARY = 0.001;

/** Line shift replay as the merge does it (noteMerge.normalize): below the line, strictly. */
export function replayShift(record, top) {
  return top > record.y ? top + record.delta : top;
}

/**
 * Index of the page whose [y, y + height) holds `top`, or -1. Pages sorted by
 * y. A top within the merge's tolerance of a page's start is on that page: a
 * merge rounds positions, and a page's y and what was drawn on its top edge
 * can differ in the last bits (and leave no page holding it at all).
 */
export function pageIndexAt(pages, top) {
  let lo = 0;
  let hi = pages.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const page = pages[mid];
    if (top < page.y - EPSILON) hi = mid - 1;
    else if (top >= page.y + page.height - EPSILON) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/** Pages stacked from 0 in this order: id -> y, and the end. */
function stack(pages) {
  const y = new Map();
  let at = 0;
  for (const page of pages) {
    y.set(page.id, at);
    at += page.height;
  }
  return { y, end: at };
}

/**
 * @typedef {object} LayoutRecord
 * @property {number} y - the shift's line
 * @property {number} delta
 * @property {string[]} pages - the ids of the run it removes or inserts
 * @property {"remove"|"insert"} kind
 */

/**
 * Plan a change of the page list.
 * @param {Array<{id: string, y: number, height: number}>} oldPages - the pages now, in order
 * @param {Array<{id: string, height: number}>} newPages - the pages after, in
 *   order; an id not in oldPages is a new page. Old pages keep their height.
 * @param {Array<{key: string, top: number}>} content - everything that can
 *   move with a page, by a key the caller understands
 * @returns {{pageY: Map<string, number>, oldEnd: number, newEnd: number,
 *   moves: Map<string, number>, records: LayoutRecord[], touch: Set<string>,
 *   removed: string[], added: string[]}}
 */
export function planPageLayout(oldPages, newPages, content) {
  const before = [...oldPages].sort((a, b) => a.y - b.y);
  const oldIds = new Set(before.map((p) => p.id));
  const newIds = new Set(newPages.map((p) => p.id));
  if (newIds.size !== newPages.length) throw new Error("planPageLayout: a page is listed twice");

  // Old pages that stay must keep their order (D3)
  const keptOld = before.filter((p) => newIds.has(p.id)).map((p) => p.id);
  const keptNew = newPages.filter((p) => oldIds.has(p.id)).map((p) => p.id);
  if (keptOld.join("\n") !== keptNew.join("\n")) {
    throw new Error("planPageLayout: pages cannot be reordered");
  }
  const oldHeight = new Map(before.map((p) => [p.id, p.height]));
  for (const page of newPages) {
    if (oldHeight.has(page.id) && Math.abs(oldHeight.get(page.id) - page.height) > 1e-9) {
      throw new Error(`planPageLayout: page ${page.id} changes its height`);
    }
  }

  const oldEnd = before.length ? before.at(-1).y + before.at(-1).height : 0;
  const { y: pageY, end: newEnd } = stack(newPages);
  const removed = before.filter((p) => !newIds.has(p.id)).map((p) => p.id);
  const added = newPages.filter((p) => !oldIds.has(p.id)).map((p) => p.id);

  // Moves: each content item goes with the page that holds its top
  const moves = new Map();
  const removedSet = new Set(removed);
  for (const { key, top } of content) {
    const i = pageIndexAt(before, top);
    let dy = 0;
    if (i !== -1) {
      const page = before[i];
      if (removedSet.has(page.id)) {
        throw new Error(`planPageLayout: page ${page.id} has content and cannot be removed`);
      }
      dy = pageY.get(page.id) - page.y;
    } else if (before.length > 0 && top >= oldEnd) {
      dy = newEnd - oldEnd;
    }
    moves.set(key, dy);
  }

  // Records: removed runs bottom first, in the old coordinates. The first pages
  // of a note go in under what is there, as an import always did: nothing
  // moves here, so nothing must move elsewhere either (no records).
  const records = [];
  if (before.length === 0) {
    return { pageY, oldEnd, newEnd, moves, records, touch: new Set(), removed, added };
  }
  const runs = (list, inRun) => {
    const out = [];
    let run = null;
    for (const page of list) {
      if (inRun(page)) {
        if (!run) {
          run = [];
          out.push(run);
        }
        run.push(page);
      } else run = null;
    }
    return out;
  };
  for (const run of runs(before, (p) => removedSet.has(p.id)).reverse()) {
    const last = run.at(-1);
    const height = run.reduce((sum, p) => sum + p.height, 0);
    records.push({
      kind: "remove",
      y: last.y + last.height - LINE_ABOVE_BOUNDARY,
      delta: -height,
      pages: run.map((p) => p.id),
    });
  }
  // Inserted runs top first: each run's line is where it starts in the end
  // layout, which is also where it starts once the runs above are in
  const addedSet = new Set(added);
  for (const run of runs(newPages, (p) => addedSet.has(p.id))) {
    const height = run.reduce((sum, p) => sum + p.height, 0);
    records.push({
      kind: "insert",
      y: pageY.get(run[0].id) - LINE_ABOVE_BOUNDARY,
      delta: height,
      pages: run.map((p) => p.id),
    });
  }

  // Touch: left where it is although the records would move it
  const touch = new Set();
  for (const { key, top } of content) {
    let replayed = top;
    for (const record of records) replayed = replayShift(record, replayed);
    if (Math.abs(replayed - (top + moves.get(key))) > 1e-9 && moves.get(key) === 0) touch.add(key);
  }

  return { pageY, oldEnd, newEnd, moves, records, touch, removed, added };
}

/**
 * Whether a page is empty for delete (DESIGN §4): nothing overlaps its range
 * at all. Safe, not exact: a box that only touches the page's top edge counts.
 * @param {{y: number, height: number}} page
 * @param {Array<{top: number, bottom: number}>} boxes - bounding boxes of
 *   strokes, media, measured text boxes and the measured main text
 */
export function pageIsEmpty(page, boxes) {
  const y0 = page.y;
  const y1 = page.y + page.height;
  for (const box of boxes) {
    if (box.top < y1 && box.bottom >= y0) return false;
  }
  return true;
}
