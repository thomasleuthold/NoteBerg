/**
 * Page operations on the open note (pdf_pages_design.md §4, §5.3, §6, §9).
 *
 * Every operation is a change of the page list, planned by the pure planner
 * (modules/pdfPageLayout.js) and applied here to the canvas: pages, strokes,
 * media, text boxes and recognition bands move, page items are added,
 * removed, blanked and restored, the shifts are recorded and everything is
 * saved. PageLayoutCommand makes each operation, and its undo, one step of
 * the editor's history.
 */

import { storedMedia } from "../../../modules/noteMerge.js";
import { fallbackPageSizePt } from "../../../modules/pageGeometry.js";
import { pageIsEmpty, planPageLayout } from "../../../modules/pdfPageLayout.js";
import { firstPageFileId, pagesInOrder } from "../../../modules/pdfPageList.js";

/** A page item as stored (without what the renderer adds to it), a copy. */
export function storedPage(item) {
  return structuredClone(storedMedia([item])[0]);
}

const minOf = (values) => {
  let min = Number.POSITIVE_INFINITY;
  for (const v of values) if (v < min) min = v;
  return min;
};
const maxOf = (values) => {
  let max = Number.NEGATIVE_INFINITY;
  for (const v of values) if (v > max) max = v;
  return max;
};

/** The note's page items, top to bottom (the live objects). */
export function currentPages(nc) {
  return pagesInOrder(nc.mediaManager?.getItems() ?? []);
}

/** The recognition words the note holds (they move with the ink they describe). */
function recognitionWords(nc) {
  const recognition = nc.noteData?.recognition;
  return Array.isArray(recognition?.words) ? recognition.words : [];
}

/**
 * Everything that can move with a page, by key, with its top (D10: a stroke's
 * minY, a medium's y, a box's data-y, a word's yRange.top), and the bounding
 * boxes the emptiness test looks at (the main text included, D8).
 */
export function layoutContent(nc) {
  const content = [];
  const refs = new Map();
  const extents = [];
  for (const stroke of nc.noteData?.strokes ?? []) {
    if (stroke._deleted || stroke.isDeleted || !stroke.y?.length) continue;
    const key = `s:${stroke.id}`;
    const top = minOf(stroke.y);
    content.push({ key, top });
    refs.set(key, { kind: "stroke", item: stroke });
    extents.push({ top, bottom: maxOf(stroke.y) });
  }
  for (const item of nc.mediaManager?.getItems() ?? []) {
    if (item.type === "pdf-page" || item.pending) continue;
    const key = `m:${item.id}`;
    content.push({ key, top: item.y });
    refs.set(key, { kind: "media", item });
    extents.push({ top: item.y, bottom: item.y + (item.height ?? 0) });
  }
  for (const box of nc.textEditorLayer?.layoutBoxes?.() ?? []) {
    const key = `b:${box.id}`;
    content.push({ key, top: box.y });
    refs.set(key, { kind: "box", id: box.id });
    extents.push({ top: box.y, bottom: box.y + box.height });
  }
  const main = nc.textEditorLayer?.mainTextExtent?.();
  if (main) extents.push(main);
  recognitionWords(nc).forEach((word, i) => {
    const range = word?.yRange;
    if (!range || typeof range.top !== "number") return;
    const key = `r:${i}`;
    content.push({ key, top: range.top });
    refs.set(key, { kind: "word", item: word });
  });
  return { content, refs, extents };
}

/** Whether nothing overlaps a page (DESIGN §4): it may be removed. */
export function isPageEmpty(nc, page) {
  return pageIsEmpty(page, layoutContent(nc).extents);
}

/** The file of the first page that has one (DESIGN §5.3), or null. */
export function pdfSourceOf(pages) {
  return firstPageFileId(pages);
}

/**
 * A PDF page's size in points as shown (crop box, rotation): recorded at
 * import, or read from its file for pages imported before that. Its aspect
 * ratio is the item's either way; without the file, an A4-wide page.
 * @param {object} page
 * @param {(fileId: string, pageIndex: number) => Promise<object>} [loadPage]
 * @returns {Promise<[number, number]>}
 */
export async function sourcePageSize(page, loadPage) {
  if (Array.isArray(page.pageSize) && page.pageSize.length === 2) return page.pageSize;
  if (loadPage && page.fileId) {
    try {
      const viewport = (await loadPage(page.fileId, page.pageIndex)).getViewport({ scale: 1 });
      if (viewport.width > 0 && viewport.height > 0) return [viewport.width, viewport.height];
    } catch (_e) {
      // The file is not here yet: fall back to the item's proportions
    }
  }
  return fallbackPageSizePt(page);
}

/**
 * A PDF page turned blank in place (D4, §6): same id, place and size; the
 * size in points it had (`pageSize`) so export makes the same page.
 */
export function blankOf(page, pageSize) {
  const { fileId: _f, pageIndex: _p, pdfFileId: _pf, ...rest } = storedPage(page);
  return { ...rest, blank: true, fileId: null, pageIndex: null, pageSize };
}

/**
 * Apply a new page list to the canvas.
 * @param {object} nc - the NoteCanvas
 * @param {object[]} after - the page items wanted, in order (stored form; their
 *   y is ignored, the planner stacks them)
 * @param {{undoes?: (record: object) => string|undefined,
 *   onProgress?: (current: number, total: number) => void}} [options] - the
 *   stamp of the shift each record reverses (an undo or redo); progress of the
 *   media save
 * @returns {{records: object[], removed: object[]}} the records as recorded
 *   (with their stamps), and the page items removed (stored form)
 */
export function applyPageLayout(nc, after, { undoes, onProgress } = {}) {
  const before = currentPages(nc);
  const { content, refs } = layoutContent(nc);
  // Throws for a reorder, or for removing a page that holds content
  const plan = planPageLayout(
    before.map((p) => ({ id: p.id, y: p.y, height: p.height })),
    after.map((p) => ({ id: p.id, height: p.height })),
    content,
  );

  // Pending typing is committed by the caller, before this runs: here it could
  // run inside an undo, and pushing a step then would corrupt the history

  // 1. Record the shifts first: what moves below is stamped as having seen them
  const recorded = [];
  for (const record of plan.records) {
    const stamp = undoes?.(record);
    const shift = nc.versions
      ? nc.versions.recordShift(nc.noteData, {
          y: record.y,
          delta: record.delta,
          pages: true,
          ...(stamp ? { undoes: stamp } : {}),
        })
      : null;
    recorded.push({ ...record, v: shift?.v });
  }

  // 2. Move the content with its page
  let strokesMoved = false;
  let wordsMoved = false;
  const boxMoves = new Map();
  for (const [key, dy] of plan.moves) {
    if (dy === 0) continue;
    const ref = refs.get(key);
    if (ref.kind === "stroke") {
      for (let i = 0; i < ref.item.y.length; i++) ref.item.y[i] += dy;
      strokesMoved = true;
    } else if (ref.kind === "media") {
      ref.item.y += dy;
    } else if (ref.kind === "box") {
      boxMoves.set(ref.id, dy);
    } else if (ref.kind === "word") {
      ref.item.yRange.top += dy;
      ref.item.yRange.bottom += dy;
      wordsMoved = true;
    }
  }
  // Left in place although the records would move it: stamped (R5)
  let boxesTouched = false;
  for (const key of plan.touch) {
    const ref = refs.get(key);
    if (ref?.kind === "stroke" || ref?.kind === "media") nc.versions?.touch(ref.item);
    if (ref?.kind === "box") {
      nc.versions?.touchBox?.(ref.id);
      boxesTouched = true;
    }
  }

  // 3. The pages: kept ones re-stacked, new or restored ones added, blanked or
  //    unblanked ones replaced (same id), removed ones deleted
  const beforeById = new Map(before.map((p) => [p.id, p]));
  const nextPages = after.map((spec) => {
    const y = plan.pageY.get(spec.id);
    const live = beforeById.get(spec.id);
    const sameKind =
      live && Boolean(live.blank) === Boolean(spec.blank) && live.fileId === spec.fileId;
    if (sameKind) {
      live.y = y;
      return live;
    }
    return { ...structuredClone(spec), y };
  });
  const removed = plan.removed.map((id) => storedPage(beforeById.get(id)));
  const deleted = nc.noteData.deletedMedia ?? [];
  for (const id of plan.removed) if (!deleted.includes(id)) deleted.push(id);
  for (const page of nextPages) {
    const i = deleted.indexOf(page.id);
    if (i !== -1) deleted.splice(i, 1); // an undo brings it back (the stamper marks `restores`)
  }
  nc.noteData.deletedMedia = deleted;
  const others = (nc.mediaManager.getItems() ?? []).filter((i) => i.type !== "pdf-page");
  nc.mediaManager.setItems([...nextPages, ...others]);
  for (const id of plan.removed) nc.pdfTextLayerManager?.onPageRemoved?.(id);
  for (const page of nextPages) {
    if (page.blank) nc.pdfTextLayerManager?.onPageRemoved?.(page.id);
  }
  nc.noteData.pdfSource = pdfSourceOf(nextPages);

  // 4. Boxes move through the text layer, which saves the text (and the
  //    editor stamps their new positions there, NoteVersioner.stampBoxes)
  if (boxMoves.size > 0) nc.textEditorLayer?.shiftBoxes?.(boxMoves);
  else if (boxesTouched && nc.textEditorLayer?.getContent) {
    nc._onTextContentChange?.(nc.textEditorLayer.getContent(), { skipTaskCleanup: true });
  }

  // 5. Save: strokes (and the recognition they carry, and the recorded shifts),
  //    then media
  nc.spatialIndex?.build?.(nc.noteData.strokes);
  if (strokesMoved || wordsMoved || recorded.length > 0) {
    nc.strokesChanged = true;
    nc.strokeManager?.markDirty?.();
    nc.strokeManager?.forceSave?.();
  }
  nc.mediaChanged = true;
  // The one save of this change: a caller awaits it (nc._mediaSaveRunning)
  // rather than starting another pass
  const saved = nc._saveMediaChanges?.(onProgress);

  // 6. Show it
  if (nc.renderer) {
    nc.renderer.showA4PageBreaks = nextPages.length === 0;
    nc.renderer.forceRedraw?.();
  }
  // The selectable PDF text follows its pages now, not at the next scroll
  nc._updatePdfTextLayers?.();
  nc._renderPdfControls?.();
  nc._loadPdfOutline?.().then(() => nc.navigator && nc._updateNavigatorSubjects?.());
  nc._updateNavigatorSubjects?.();
  const needed = plan.newEnd + 500;
  if (needed > (nc.contentHeight ?? 0)) nc._expandCanvas?.(needed - nc.contentHeight);

  return { records: recorded, removed, saved, plan };
}

/** The ids of a record's pages, as a key. */
const runKey = (record) => [...record.pages].sort().join("\n");

/**
 * One page operation as one step of the history (DESIGN §4): delete, insert
 * from a PDF, insert blank pages. Undo applies the page list before, redo the
 * one after; each records the inverse shifts and names the shifts it reverses
 * (`undoes`, §9 R3). The page items are kept whole (R7), so a removed page
 * comes back as it was, with its `restores` (the stamper sets it).
 */
export class PageLayoutCommand {
  /**
   * @param {object[]} before - the page items before (stored form)
   * @param {object[]} after - the page items after (stored form)
   * @param {object[]} records - the records the operation wrote (with stamps)
   */
  constructor(before, after, records) {
    this.before = before.map(storedPage);
    this.after = after.map(storedPage);
    this.lastRecords = records;
    /** Why the last undo or redo was refused, for the caller's message. */
    this.refusal = null;
  }

  /** The stamps of the last records, matched by the pages each run covers. */
  _undoes() {
    const byRun = new Map(this.lastRecords.map((r) => [runKey(r), r.v]));
    return (record) => byRun.get(runKey(record));
  }

  _apply(nc, pages) {
    this.refusal = null;
    try {
      const { records } = applyPageLayout(nc, pages, { undoes: this._undoes() });
      this.lastRecords = records;
    } catch (error) {
      // Only an undo of an insert can meet this: someone wrote on an added page
      if (/has content/.test(error.message)) this.refusal = "content";
      throw error;
    }
  }

  undo(nc) {
    this._apply(nc, this.before);
  }

  redo(nc) {
    this._apply(nc, this.after);
  }

  /** Files an undo or redo brings back: kept while the note is open (D12). */
  referencedFileIds() {
    return [...this.before, ...this.after].map((p) => p.fileId).filter(Boolean);
  }

  cleanup() {}
}

/**
 * Delete pages (D4, §5.3): an empty page is removed, a page with anything on
 * it becomes a blank page of its size in place, an already blank page with
 * content stays.
 * @param {object} nc
 * @param {string[]} ids
 * @param {{loadPage?: Function}} [options] - pdfManager.loadPdfPage, to read the
 *   size of pages imported before it was recorded
 * @returns {Promise<{removed: number, blanked: number, kept: number, command: PageLayoutCommand|null}>}
 */
export async function deletePages(nc, ids, { loadPage } = {}) {
  // Typing first, as its own undo step, and the box left (DESIGN §4.1)
  nc.textEditorLayer?.commitEditing?.();
  const wanted = new Set(ids);
  // Sizes first (the only await), and only of the pages that will be blanked:
  // an empty page is removed and needs none. A PDF imported before sizes were
  // recorded reads each from its file, which for "Delete PDF" on a long one
  // was every page. The layout is read again after it
  const sizes = new Map();
  const { extents: seen } = layoutContent(nc);
  for (const page of currentPages(nc)) {
    if (!wanted.has(page.id) || page.blank || pageIsEmpty(page, seen)) continue;
    sizes.set(page.id, await sourcePageSize(page, loadPage));
  }
  // The note closed during the await: nothing to change
  if (!nc.noteData || !nc.mediaManager) return { removed: 0, blanked: 0, kept: 0, command: null };
  const pages = currentPages(nc);
  const { extents } = layoutContent(nc);
  let removed = 0;
  let blanked = 0;
  let kept = 0;
  const after = [];
  for (const page of pages) {
    if (!wanted.has(page.id)) {
      after.push(storedPage(page));
      continue;
    }
    if (pageIsEmpty(page, extents)) {
      removed++;
      continue;
    }
    if (page.blank) {
      kept++;
      after.push(storedPage(page));
      continue;
    }
    blanked++;
    // Written on meanwhile (during the await): its size read now
    after.push(blankOf(page, sizes.get(page.id) ?? (await sourcePageSize(page, loadPage))));
  }
  if (removed === 0 && blanked === 0) return { removed, blanked, kept, command: null };
  const before = pages.map(storedPage);
  const { records } = applyPageLayout(nc, after);
  const command = new PageLayoutCommand(before, after, records);
  nc.historyManager?.push(command);
  return { removed, blanked, kept, command };
}

/**
 * Insert pages (§5.2, §6) at a target: "start", "end", or after a page id.
 * @param {object} nc
 * @param {object[]} newPages - page items to add (stored form, with their height)
 * @param {"start"|"end"|{after: string}} target
 * @param {{onProgress?: (current: number, total: number) => void}} [options] -
 *   progress of the media save the insert starts (a PDF import shows it)
 * @returns {PageLayoutCommand|null}
 */
export function insertPages(nc, newPages, target, { onProgress } = {}) {
  if (newPages.length === 0) return null;
  // Typing first, as its own undo step, and the box left (DESIGN §4.1)
  nc.textEditorLayer?.commitEditing?.();
  const pages = currentPages(nc);
  const before = pages.map(storedPage);
  let at = before.length;
  if (target === "start") at = 0;
  else if (target && typeof target === "object" && target.after) {
    const i = before.findIndex((p) => p.id === target.after);
    if (i !== -1) at = i + 1;
  }
  const after = [...before.slice(0, at), ...newPages.map(storedPage), ...before.slice(at)];
  const { records } = applyPageLayout(nc, after, { onProgress });
  const command = new PageLayoutCommand(before, after, records);
  nc.historyManager?.push(command);
  return command;
}
