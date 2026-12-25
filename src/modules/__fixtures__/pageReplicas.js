/**
 * Several devices changing the pages of one note, for merge tests (pdf_pages_design.md
 * §9, R8).
 *
 * Builds on mergeReplicas.js: each Device holds the note as its editor would,
 * with its own clock and stamper. Page operations run through the real code
 * (pdfPages/pageLayout.js: the planner, the shift records, the stamping and
 * the undo command), on a stand-in of the editor that holds only what page
 * operations touch: strokes, media, text boxes (in the note's HTML, laid out,
 * moved and stamped as the text layer and NoteCanvas do), the history. Text
 * merges three-way against what the device and the server last agreed on.
 *
 * Every stroke and box remembers the page it was put on and its offset there,
 * so a merged note can be checked for content on the wrong page, and for
 * pages that overlap or leave a gap.
 */

import { HistoryManager } from "../../components/NoteCanvas/HistoryManager.js";
import { MediaManager } from "../../components/NoteCanvas/MediaManager.js";
import { blankPageItem } from "../../components/NoteCanvas/pdfPages/pageItems.js";
import { deletePages, insertPages } from "../../components/NoteCanvas/pdfPages/pageLayout.js";
import { attemptMerge } from "../noteMerge.js";
import { pagesInOrder } from "../pdfPageList.js";
import { parseContent, serializeContent } from "../textBoxes.js";
import { canonical, clone, Device, emptyNote, World } from "./mergeReplicas.js";
import { attemptMerge as releasedAttemptMerge } from "./released/noteMerge.js";
import { NoteVersioner as ReleasedVersioner } from "./released/noteVersions.js";

const PAGE_WIDTH = 1200;
/** A box's measured height (the stand-in has no layout). */
const BOX_HEIGHT = 40;

/** The text boxes of a note, placed ones only. */
export function boxesOf(note) {
  return parseContent(note.content ?? "").boxes.filter((b) => b.y !== null);
}

/** A PDF page item as an import makes it. */
export function pdfPage(id, pageIndex, y, height) {
  return {
    id,
    type: "pdf-page",
    fileId: "pdf-1",
    pageIndex,
    pageSize: [600, height / 2],
    x: 0,
    y,
    width: PAGE_WIDTH,
    height,
  };
}

/** A note with `count` PDF pages of varied heights, stacked from 0. */
export function noteWithPages(count = 4) {
  const note = emptyNote();
  let y = 0;
  for (let i = 1; i <= count; i++) {
    const height = 300 + ((i * 70) % 200);
    note.media.push(pdfPage(`p${i}`, i, y, height));
    y += height;
  }
  note.pdfSource = "pdf-1";
  return note;
}

/** The ways a merged note can show pages wrongly. */
export function layoutFaults(note) {
  const pages = pagesInOrder(note.media);
  const faults = [];
  let end = 0;
  for (const page of pages) {
    if (Math.abs(page.y - end) > 1e-6) {
      faults.push(`${page.id} at ${page.y}, expected ${end} (${page.y < end ? "overlap" : "gap"})`);
    }
    end = page.y + page.height;
  }
  return faults;
}

export class PageWorld extends World {
  constructor(pages = 4) {
    super();
    this.server = noteWithPages(pages);
    /** stroke id -> {page, offset}: where the user put it */
    this.homes = new Map();
  }

  addDevice(name, { skew = 0, released = false } = {}) {
    const device = released
      ? new ReleasedDevice(this, name, skew)
      : new PageDevice(this, name, skew);
    this.devices.push(device);
    return device;
  }

  /**
   * Strokes not where their user put them: on another page, or at another
   * offset on theirs. A stroke whose page is gone is not counted (it was drawn
   * on a page another device removed meanwhile, as accepted in §9).
   */
  misplaced(note) {
    const pages = new Map(pagesInOrder(note.media).map((p) => [p.id, p]));
    const out = [];
    const check = (id, top, tolerance) => {
      const home = this.homes.get(id);
      const page = home && pages.get(home.page);
      if (!page) return;
      if (Math.abs(top - (page.y + home.offset)) > tolerance) {
        out.push(`${id} on ${home.page}+${home.offset}: at ${top}, page at ${page.y}`);
      }
    };
    for (const stroke of note.strokes) {
      if (!stroke._deleted) check(stroke.id, Math.min(...stroke.y), 1e-6);
    }
    // A box's position is stored to 1/1000 px (formatPosition) and page
    // heights are fractional: each page operation that moves it rounds again
    // (up to 0.0005 px), so it may drift that much per operation, unseen
    for (const box of boxesOf(note)) check(box.id, box.y, 0.02);
    return out;
  }
}

export class PageDevice extends Device {
  constructor(world, name, skew) {
    super(world, name, skew);
    this.history = new HistoryManager();
    this.pageOps = 0; // page operations since the last sync
    /** The text this device and the server last agreed on: the merge's base */
    this.base = this.note.content ?? "";
  }

  pages() {
    return pagesInOrder(this.note.media);
  }

  /** The editor as page operations see it, over this device's note. */
  _editor() {
    const note = this.note;
    const mediaManager = new MediaManager(note.id, note.media);
    // The text layer as page operations use it, over the note's HTML
    const textEditorLayer = {
      layoutBoxes: () => boxesOf(note).map((b) => ({ id: b.id, y: b.y, height: BOX_HEIGHT })),
      mainTextExtent: () => null,
      commitEditing() {},
      flushHistory() {},
      getContent: () => note.content ?? "",
      shiftBoxes: (moves) => {
        const parsed = parseContent(note.content ?? "");
        for (const box of parsed.boxes) {
          if (moves.has(box.id)) box.y = Math.max(0, box.y + moves.get(box.id));
        }
        nc._onTextContentChange(serializeContent(parsed));
      },
    };
    const nc = {
      noteId: note.id,
      noteData: note,
      versions: this.versions,
      mediaManager,
      historyManager: this.history,
      textEditorLayer,
      // As NoteCanvas: a box moved gets a fresh shift record before it is saved
      _onTextContentChange: (html) => {
        note.content = this.versions.stampBoxes ? this.versions.stampBoxes(html, note).html : html;
      },
      strokeManager: { markDirty() {}, forceSave() {} },
      contentHeight: 1e9,
      _saveMediaChanges: () => {
        note.media = mediaManager.getItems();
      },
    };
    this.history.setNoteCanvas(nc);
    // Strokes the editor shows: erased ones are not part of the layout
    note.strokes = note.strokes.filter((s) => !s._deleted);
    return nc;
  }

  /** Draw a stroke on a page, `offset` below its top. */
  drawOnPage(pageId, offset, options = {}) {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page) return null;
    const id = this.draw(page.y + offset, options);
    this.world.homes.set(id, { page: pageId, offset });
    return id;
  }

  /** Write a text box on a page, its top `offset` below the page's. */
  addBoxOnPage(pageId, offset) {
    const page = this.pages().find((p) => p.id === pageId);
    if (!page) return null;
    const id = `${this.name}-t${++this.counter}`;
    const parsed = parseContent(this.note.content ?? "");
    parsed.boxes.push({ id, x: 10, y: page.y + offset, w: 300, html: "<p>box</p>" });
    this._editor()._onTextContentChange(serializeContent(parsed));
    this.world.homes.set(id, { page: pageId, offset });
    this._edited();
    return id;
  }

  async deletePage(pageId) {
    const nc = this._editor();
    const result = await deletePages(nc, [pageId]);
    this.note = nc.noteData;
    if (result.command) this.pageOps++;
    this._edited();
    return result;
  }

  insertBlankAfter(pageId) {
    const nc = this._editor();
    const blank = {
      ...blankPageItem({ size: "a4" }, PAGE_WIDTH),
      id: `${this.name}-b${++this.counter}`,
    };
    insertPages(nc, [blank], pageId ? { after: pageId } : "start");
    this.pageOps++;
    this._edited();
    return blank.id;
  }

  /** Undo the last step if it is a page operation (as the editor's Ctrl+Z). */
  undoPageOp() {
    if (!this.history.canUndo()) return false;
    this._editor();
    const done = this.history.undo();
    if (done) {
      this.pageOps++;
      this._edited();
    }
    return done;
  }

  /** A take-in that changed the note clears the editor's history (NoteCanvas._applyTakeIn). */
  takeIn(stored) {
    const shape = (n) => JSON.stringify(n.media) + JSON.stringify(n.strokes) + (n.content ?? "");
    const before = shape(this.note);
    const local = this.saved();
    // Elements, shifts and the text (three-way, boxes following the shifts)
    const merged = { ...local, ...this._merge(local, stored, { base: this.base }) };
    this.note = clone(merged);
    this.versions.adopt(this.note);
    this.base = this.note.content ?? "";
    if (shape(this.note) !== before) this.history.clear();
    return merged;
  }

  _merge(local, stored, opts) {
    return attemptMerge(local, stored, opts);
  }

  sync() {
    this.pageOps = 0;
    return super.sync();
  }
}

/**
 * A device that runs the released merge and stamper (0.5.44): it draws on the
 * pages and syncs, but has no page operations.
 */
export class ReleasedDevice extends PageDevice {
  constructor(world, name, skew) {
    super(world, name, skew);
    this.released = true;
    this.versions = new ReleasedVersioner({ clock: this.clock });
    this.versions.adopt(this.note);
  }

  _merge(local, stored, opts) {
    return releasedAttemptMerge(local, stored, opts);
  }

  /** It writes boxes too, as the released version does (without shift records). */
  addBoxOnPage(pageId, offset) {
    return super.addBoxOnPage(pageId, offset);
  }

  async deletePage() {
    return "skipped";
  }

  insertBlankAfter() {
    return "skipped";
  }

  undoPageOp() {
    return "skipped";
  }
}

export { clone };

/** A small seeded random generator (mulberry32). */
export function random(seed) {
  let t = seed >>> 0;
  const next = () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n) => Math.floor(next() * n),
    pick: (items) => items[Math.floor(next() * items.length)],
  };
}

export const SCENARIOS = {
  // Every page operation pulled before and pushed after (D13 while online)
  syncedAround: { devices: 3, beforeAndAfter: true, onePerSync: false },
  // Offline on two devices, at most one page operation each before syncing
  realistic: { devices: 2, beforeAndAfter: false, onePerSync: true },
  // Every device changing pages between syncs
  free: { devices: 3, beforeAndAfter: false, onePerSync: false },
  // As realistic, beside a device on the released version that draws and syncs
  mixed: { devices: 3, beforeAndAfter: false, onePerSync: true, released: ["cccc"] },
  // With text boxes too (slower: every sync merges the text three-way)
  syncedAroundBoxes: { devices: 3, beforeAndAfter: true, onePerSync: false, boxes: true },
  realisticBoxes: { devices: 2, beforeAndAfter: false, onePerSync: true, boxes: true },
  mixedBoxes: {
    devices: 3,
    beforeAndAfter: false,
    onePerSync: true,
    released: ["cccc"],
    boxes: true,
  },
};

/**
 * One random history of devices drawing on pages, deleting and inserting
 * pages, undoing and syncing; then everyone syncs until they agree.
 * @param {number} seed
 * @param {{devices: number, beforeAndAfter: boolean, onePerSync: boolean}} scenario
 * @param {{steps?: number, log?: (step: number, device: PageDevice, what: string) => void,
 *   collect?: boolean}} [options] - collect: every few steps, every device's
 *   current version (unsynced), to check the merge laws on
 * @returns {Promise<{agree: boolean, layout: string[], misplaced: string[], strokes: number,
 *   versions: Array<Array<object>>}>}
 */
export async function playPages(seed, scenario, { steps = 50, log, collect = false } = {}) {
  const versions = [];
  const { devices: count, beforeAndAfter, onePerSync, released = [], boxes = false } = scenario;
  const rnd = random(seed);
  const world = new PageWorld(4);
  const names = ["aaaa", "bbbb", "cccc"];
  const skews = [0, 5_000, -60_000];
  const devices = names
    .slice(0, count)
    .map((n, i) => world.addDevice(n, { skew: skews[i], released: released.includes(n) }));

  const pageOp = async (d, op) => {
    if (onePerSync && d.pageOps > 0) return "skipped";
    if (beforeAndAfter) d.sync();
    const result = await op();
    if (beforeAndAfter) d.sync();
    return result;
  };

  for (let step = 0; step < steps; step++) {
    const d = rnd.pick(devices);
    const pages = d.pages();
    const roll = rnd.int(20);
    let what;
    if (roll < 8 && pages.length > 0) {
      const page = rnd.pick(pages);
      const offset = 10 + rnd.int(Math.max(1, page.height - 40));
      // Now and then exactly on the page's top edge (a page boundary)
      const at = offset % 7 === 0 ? 0 : offset;
      // With boxes: every fifth one a text box (they follow the shifts by their own record)
      if (boxes && offset % 5 === 0) {
        what = `box ${d.addBoxOnPage(page.id, at)} on ${page.id}`;
      } else {
        what = `draw ${d.drawOnPage(page.id, at)} on ${page.id}`;
      }
    } else if (roll < 10 && pages.length > 1) {
      const page = rnd.pick(pages);
      const r = await pageOp(d, () => d.deletePage(page.id));
      what = `delete ${page.id}: ${r === "skipped" ? r : `removed ${r.removed}, blanked ${r.blanked}`}`;
    } else if (roll < 12 && pages.length > 0) {
      const after = rnd.int(4) === 0 ? null : rnd.pick(pages).id;
      const r = await pageOp(d, () => d.insertBlankAfter(after));
      what = `insert ${r} after ${after ?? "start"}`;
    } else if (roll < 13) {
      what = `undo: ${await pageOp(d, () => d.undoPageOp())}`;
    } else {
      d.sync();
      what = "sync";
    }
    log?.(step, d, what, world);
    if (collect && step % 5 === 4) versions.push(devices.map((x) => x.saved()));
  }
  for (let round = 0; round < 3; round++) for (const d of devices) d.sync();

  // The updated devices must agree; a released one shows what its merge makes
  const updated = devices.filter((d) => !d.released);
  const shown = updated.map((d) => {
    const note = d.saved();
    return { ...canonical(note), boxes: boxesOf(note).map((b) => `${b.id}:${b.x},${b.y}`) };
  });
  const agree = shown.every((s) => JSON.stringify(s) === JSON.stringify(shown[0]));
  const note = updated[0].saved();
  const releasedNote = devices.find((d) => d.released)?.saved() ?? null;
  return {
    agree,
    layout: layoutFaults(note),
    misplaced: world.misplaced(note),
    strokes: note.strokes.length,
    boxes: boxesOf(note).length,
    world,
    note,
    versions,
    released: releasedNote && {
      layout: layoutFaults(releasedNote),
      misplaced: world.misplaced(releasedNote),
    },
  };
}
