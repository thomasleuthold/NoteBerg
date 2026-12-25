/**
 * Page operations on the open note (pdf_pages_design.md §4, §5.3, §6, §9): what
 * deleting and inserting pages, and undoing that, does to pages, ink, media,
 * text boxes and recognition, and what another device gets from the merge.
 *
 * Real: the planner, MediaManager, NoteVersioner, HistoryManager and the
 * merge. Stand-ins: the text layer's DOM (boxes as a list), saving, drawing.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../modules/storage.js", () => {
  let n = 0;
  return { generateId: () => `gen-${++n}`, getFile: vi.fn(() => Promise.resolve(null)) };
});

const { createClock } = await import("../../../modules/hlc.js");
const { NoteVersioner } = await import("../../../modules/noteVersions.js");
const { mergeNoteParts } = await import("../../../modules/noteMerge.js");
const { MediaManager } = await import("../MediaManager.js");
const { HistoryManager } = await import("../HistoryManager.js");
const { blankPageItem } = await import("./pageItems.js");
const { deletePages, insertPages, PageLayoutCommand } = await import("./pageLayout.js");

const WALL = 1_700_000_000_000;

// Four PDF pages: p1 0..300, p2 300..500, p3 500..800, p4 800..1050
const page = (id, pageIndex, y, height) => ({
  id,
  type: "pdf-page",
  fileId: "pdf-1",
  pageIndex,
  pageSize: [600, height * 0.5],
  x: 0,
  y,
  width: 1200,
  height,
  z: pageIndex,
});
const PAGES = () => [
  page("p1", 1, 0, 300),
  page("p2", 2, 300, 200),
  page("p3", 3, 500, 300),
  page("p4", 4, 800, 250),
];
const stroke = (id, top, height = 10) => ({
  id,
  x: [10, 20],
  y: [top, top + height],
  pressure: [0.5, 0.5],
  width: 2,
});

/** The editor as page operations see it. */
function editor({ strokes = [], media = [], boxes = [], words = [], mainText = null } = {}) {
  const noteData = {
    id: "n1",
    strokes,
    deletedStrokes: [],
    media: [...PAGES(), ...media],
    deletedMedia: [],
    recognition: words.length ? { words } : null,
    pdfSource: "pdf-1",
    content: "",
  };
  const versions = new NoteVersioner({ clock: createClock({ device: "aaaa", wall: () => WALL }) });
  versions.adopt(noteData);
  const mediaManager = new MediaManager("n1", noteData.media);
  const boxList = boxes.map((b) => ({ ...b }));
  const nc = {
    noteId: "n1",
    noteData,
    versions,
    mediaManager,
    historyManager: new HistoryManager(),
    textEditorLayer: {
      layoutBoxes: () => boxList.map((b) => ({ ...b })),
      mainTextExtent: () => mainText,
      shiftBoxes: (moves) => {
        for (const b of boxList) b.y = Math.max(0, b.y + (moves.get(b.id) ?? 0));
      },
      // Typing not yet an undo step becomes one when committed; leaving the
      // active box removes it if it is empty (TextLayer._deactivate)
      pendingTyping: false,
      flushHistory: vi.fn(() => nc.textEditorLayer.commitTyping()),
      commitEditing: vi.fn(() => {
        nc.textEditorLayer.commitTyping();
        const empty = boxList.findIndex((b) => b.empty);
        if (empty !== -1) boxList.splice(empty, 1);
      }),
      commitTyping: () => {
        if (!nc.textEditorLayer.pendingTyping) return;
        nc.textEditorLayer.pendingTyping = false;
        nc.historyManager.push({ typing: true, undo: vi.fn(), redo: vi.fn() });
      },
      getContent: () => "",
    },
    strokeManager: { markDirty: vi.fn(), forceSave: vi.fn() },
    spatialIndex: { build: vi.fn() },
    renderer: { forceRedraw: vi.fn() },
    contentHeight: 100_000,
    _saveMediaChanges: vi.fn(() => {
      noteData.media = mediaManager.getItems();
    }),
    _renderPdfControls: vi.fn(),
    _updateNavigatorSubjects: vi.fn(),
    _loadPdfOutline: vi.fn(() => Promise.resolve()),
    _expandCanvas: vi.fn(),
  };
  nc.historyManager.setNoteCanvas(nc);
  nc.boxes = boxList;
  return nc;
}

const pages = (nc) =>
  nc.mediaManager
    .getItems()
    .filter((m) => m.type === "pdf-page")
    .sort((a, b) => a.y - b.y);
const layout = (nc) => pages(nc).map((p) => `${p.id}${p.blank ? "(blank)" : ""}@${p.y}`);
const topOf = (nc, id) => Math.min(...nc.noteData.strokes.find((s) => s.id === id).y);

describe("deleting pages (D4, §5.3)", () => {
  it("removes an empty page and moves the pages and content below it up", async () => {
    const nc = editor({
      strokes: [stroke("onP1", 100), stroke("onP3", 600), stroke("below", 1100)],
      media: [{ id: "img", type: "image", fileId: "i1", x: 0, y: 900, width: 50, height: 50 }],
      boxes: [{ id: "tb_1", y: 820, height: 40 }],
      words: [{ text: "word", yRange: { top: 610, bottom: 640 } }],
    });
    const result = await deletePages(nc, ["p2"]);

    expect(result).toMatchObject({ removed: 1, blanked: 0, kept: 0 });
    expect(layout(nc)).toEqual(["p1@0", "p3@300", "p4@600"]);
    expect(topOf(nc, "onP1")).toBe(100);
    expect(topOf(nc, "onP3")).toBe(400);
    expect(topOf(nc, "below")).toBe(900);
    expect(nc.mediaManager.getItems().find((m) => m.id === "img").y).toBe(700);
    expect(nc.boxes[0].y).toBe(620);
    expect(nc.noteData.recognition.words[0].yRange).toEqual({ top: 410, bottom: 440 });
    expect(nc.noteData.deletedMedia).toEqual(["p2"]);
    // Recorded for the merge: below the removed page's end (just above it, so
    // what starts there moves too), up by its height
    expect(nc.noteData.shifts).toEqual([expect.objectContaining({ y: 499.999, delta: -200 })]);
  });

  it("blanks a page with anything on it in place, its size and id kept, nothing moving", async () => {
    const nc = editor({ strokes: [stroke("touchesP2", 290, 20), stroke("onP3", 600)] });
    const result = await deletePages(nc, ["p2"]);

    expect(result).toMatchObject({ removed: 0, blanked: 1 });
    expect(layout(nc)).toEqual(["p1@0", "p2(blank)@300", "p3@500", "p4@800"]);
    const blank = pages(nc)[1];
    expect(blank).toMatchObject({
      fileId: null,
      pageIndex: null,
      pageSize: [600, 100],
      height: 200,
    });
    expect(topOf(nc, "onP3")).toBe(600);
    expect(nc.noteData.shifts ?? []).toEqual([]);
    expect(nc.noteData.pdfSource).toBe("pdf-1");
  });

  it("counts the main text and text boxes as content (D8)", async () => {
    // The main text covers p1 only; a box sits on p4; p2 is empty
    const nc = editor({
      mainText: { top: 16, bottom: 290 },
      boxes: [{ id: "tb", y: 900, height: 30 }],
    });
    const result = await deletePages(nc, ["p1", "p2", "p4"]);
    expect(result).toMatchObject({ removed: 1, blanked: 2 });
    expect(layout(nc)).toEqual(["p1(blank)@0", "p3@300", "p4(blank)@600"]);
    expect(nc.boxes[0].y).toBe(700);
  });

  it("does both in one step for a mixed selection, and keeps a blank page that has content", async () => {
    const nc = editor({ strokes: [stroke("onP3", 600)] });
    const first = await deletePages(nc, ["p3"]);
    expect(first).toMatchObject({ blanked: 1 });
    const second = await deletePages(nc, ["p2", "p3", "p4"]);
    expect(second).toMatchObject({ removed: 2, blanked: 0, kept: 1 });
    expect(layout(nc)).toEqual(["p1@0", "p3(blank)@300"]);
    expect(nc.historyManager.undoStack).toHaveLength(2);
  });

  it("Delete PDF on a note with ink leaves blank pages, and clears pdfSource (§5.3)", async () => {
    const nc = editor({ strokes: [stroke("onP1", 100)] });
    await deletePages(nc, ["p1", "p2", "p3", "p4"]);
    expect(layout(nc)).toEqual(["p1(blank)@0"]);
    expect(nc.noteData.pdfSource).toBeNull();
  });

  it("reads from the file only the size of a page it blanks (pages imported before sizes were kept)", async () => {
    const nc = editor({ strokes: [stroke("onP3", 600)] });
    for (const page of nc.mediaManager.getItems()) delete page.pageSize;
    const loadPage = vi.fn(async () => ({ getViewport: () => ({ width: 600, height: 150 }) }));
    await deletePages(nc, ["p1", "p2", "p3", "p4"], { loadPage });
    // p1, p2 and p4 are empty and removed: only p3 is read
    expect(loadPage).toHaveBeenCalledTimes(1);
    expect(loadPage).toHaveBeenCalledWith("pdf-1", 3);
    expect(pages(nc)).toEqual([
      expect.objectContaining({ id: "p3", blank: true, pageSize: [600, 150] }),
    ]);
  });

  it("does nothing, and records no step, when nothing can be deleted", async () => {
    const nc = editor({ strokes: [stroke("onP2", 350)] });
    await deletePages(nc, ["p2"]);
    const again = await deletePages(nc, ["p2"]);
    expect(again).toMatchObject({ removed: 0, blanked: 0, kept: 1, command: null });
    expect(nc.historyManager.undoStack).toHaveLength(1);
  });
});

describe("undo and redo (one step, §4; undoes, §9 R3)", () => {
  it("brings removed and blanked pages back as they were, content in place", async () => {
    const nc = editor({ strokes: [stroke("onP3", 600), stroke("onP2", 310)] });
    // p2 has ink: blanked; p4 empty: removed
    await deletePages(nc, ["p2", "p4"]);
    expect(layout(nc)).toEqual(["p1@0", "p2(blank)@300", "p3@500"]);

    nc.historyManager.undo();
    expect(layout(nc)).toEqual(["p1@0", "p2@300", "p3@500", "p4@800"]);
    expect(pages(nc)[1]).toMatchObject({ fileId: "pdf-1", pageIndex: 2 });
    expect(nc.noteData.deletedMedia).toEqual([]);
    expect(topOf(nc, "onP3")).toBe(600);
    // The undo's shift names the removal it reverses
    const [removal, back] = nc.noteData.shifts;
    expect(back).toMatchObject({ delta: 250, undoes: removal.v });

    nc.historyManager.redo();
    expect(layout(nc)).toEqual(["p1@0", "p2(blank)@300", "p3@500"]);
  });

  it("moves back what moved: content below a removed page returns", async () => {
    const nc = editor({ strokes: [stroke("onP4", 900)] });
    await deletePages(nc, ["p2"]);
    expect(topOf(nc, "onP4")).toBe(700);
    nc.historyManager.undo();
    expect(topOf(nc, "onP4")).toBe(900);
  });

  it("refuses to undo an insert once someone wrote on an added page; the step stays", async () => {
    const nc = editor();
    const blank = { ...blankPageItem({ size: "a4" }, 1200), id: "new" };
    insertPages(nc, [blank], { after: "p1" });
    expect(layout(nc)[1]).toBe("new(blank)@300");
    nc.noteData.strokes.push(stroke("onNew", 400));

    expect(nc.historyManager.undo()).toBe(false);
    expect(nc.historyManager.undoStack.at(-1)).toBeInstanceOf(PageLayoutCommand);
    expect(nc.historyManager.undoStack.at(-1).refusal).toBe("content");
    expect(layout(nc)[1]).toBe("new(blank)@300");
  });
});

describe("typing during a page operation (§4.1)", () => {
  it("commits pending typing as its own step before the operation's", async () => {
    const nc = editor();
    nc.textEditorLayer.pendingTyping = true;
    await deletePages(nc, ["p2"]);
    expect(nc.historyManager.undoStack.map((c) => (c.typing ? "typing" : "pages"))).toEqual([
      "typing",
      "pages",
    ]);
  });

  it("leaves the active box first: an empty one is not content that blanks a page", async () => {
    const nc = editor({ boxes: [{ id: "tb_new", y: 350, height: 30, empty: true }] });
    const result = await deletePages(nc, ["p2"]);
    expect(result).toMatchObject({ removed: 1, blanked: 0 });
  });

  it("commits typing before an insert too", () => {
    const nc = editor();
    nc.textEditorLayer.pendingTyping = true;
    insertPages(nc, [{ ...blankPageItem({}, 1200), id: "b" }], "end");
    expect(nc.historyManager.undoStack.map((c) => Boolean(c.typing))).toEqual([true, false]);
  });

  it("pushes no step from inside an undo or redo: the stacks stay in order", async () => {
    const nc = editor();
    await deletePages(nc, ["p2"]);
    insertPages(nc, [{ ...blankPageItem({}, 1200), id: "b" }], "end");
    nc.historyManager.undo();
    // Typing that was waiting when the next undo ran inside the history
    nc.textEditorLayer.pendingTyping = true;
    nc.historyManager.undo();
    expect(nc.historyManager.undoStack).toEqual([]);
    expect(nc.historyManager.redoStack).toHaveLength(2);
    expect(nc.textEditorLayer.flushHistory).not.toHaveBeenCalled();
  });
});

describe("saving and showing an operation", () => {
  it("gives the media save its progress, in the one save it starts", () => {
    const nc = editor();
    const onProgress = vi.fn();
    insertPages(nc, [{ ...blankPageItem({}, 1200), id: "b" }], "end", { onProgress });
    expect(nc._saveMediaChanges).toHaveBeenCalledTimes(1);
    expect(nc._saveMediaChanges).toHaveBeenCalledWith(onProgress);
  });

  it("moves the selectable PDF text with its pages at once", async () => {
    const nc = editor();
    nc._updatePdfTextLayers = vi.fn();
    await deletePages(nc, ["p2"]);
    expect(nc._updatePdfTextLayers).toHaveBeenCalled();
  });
});

describe("inserting pages (§5.2, §6)", () => {
  it("inserts a blank page after a page: the pages and content below move down by its height", () => {
    const nc = editor({ strokes: [stroke("onP1", 100), stroke("onP2", 350)] });
    const blank = { ...blankPageItem({ size: "letter", orientation: "landscape" }, 1200), id: "b" };
    insertPages(nc, [blank], { after: "p1" });
    const h = blank.height;
    expect(layout(nc)).toEqual([
      "p1@0",
      "b(blank)@300",
      `p2@${300 + h}`,
      `p3@${500 + h}`,
      `p4@${800 + h}`,
    ]);
    expect(topOf(nc, "onP1")).toBe(100);
    expect(topOf(nc, "onP2")).toBe(350 + h);
    expect(nc.noteData.shifts).toEqual([expect.objectContaining({ y: 299.999, delta: h })]);
    // Letter landscape: 792 x 612 points
    expect(pages(nc)[1].pageSize).toEqual([792, 612]);
  });

  it("inserts at the start and at the end", () => {
    const nc = editor({ strokes: [stroke("below", 1100)] });
    insertPages(nc, [{ ...blankPageItem({}, 1200), id: "s" }], "start");
    insertPages(nc, [{ ...blankPageItem({}, 1200), id: "e" }], "end");
    expect(layout(nc)[0]).toBe("s(blank)@0");
    expect(layout(nc).at(-1)).toMatch(/^e\(blank\)@/);
    // The overflow below the last page stays attached to the end
    const end = pages(nc).at(-1);
    expect(topOf(nc, "below") - (end.y + end.height)).toBe(50);
  });
});

describe("another device's ink during the operation (§9)", () => {
  /** What device b has: the note before, plus a stroke drawn there, stamped. */
  function deviceB(strokeOnB) {
    const note = {
      id: "n1",
      strokes: [strokeOnB],
      deletedStrokes: [],
      media: PAGES(),
      deletedMedia: [],
      pdfSource: "pdf-1",
    };
    const versions = new NoteVersioner({
      clock: createClock({ device: "bbbb", wall: () => WALL + 5 }),
    });
    versions.adopt({ ...note, strokes: [] });
    versions.stamp(note);
    return note;
  }

  it("lands on its page after a removal, in either merge order", async () => {
    const nc = editor();
    await deletePages(nc, ["p2"]);
    nc.versions.stamp(nc.noteData);
    const onA = structuredClone(nc.noteData);
    const onB = deviceB(stroke("drawnOnP3", 620));
    for (const [x, y] of [
      [onA, onB],
      [onB, onA],
    ]) {
      const merged = mergeNoteParts(x, y).parts;
      const s = merged.strokes.find((st) => st.id === "drawnOnP3");
      const p3 = merged.media.find((m) => m.id === "p3");
      expect(Math.min(...s.y) - p3.y).toBe(120);
    }
  });

  it("stays on the removed page when the removal is undone (undoes, R3)", async () => {
    // b draws on p2 while a, which sees p2 empty, removes it and then undoes that
    const nc = editor();
    await deletePages(nc, ["p2"]);
    nc.historyManager.undo();
    nc.versions.stamp(nc.noteData);
    const onA = structuredClone(nc.noteData);
    const onB = deviceB(stroke("drawnOnP2", 400));
    for (const [x, y] of [
      [onA, onB],
      [onB, onA],
    ]) {
      const s = mergeNoteParts(x, y).parts.strokes.find((st) => st.id === "drawnOnP2");
      expect(Math.min(...s.y)).toBe(400);
    }
  });
});
