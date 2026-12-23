/**
 * src/components/overviewMode.test.js
 * The note previews of the overview. Its search is tested in searchTab.test.js,
 * finding and matching in modules/search/searchNotes.test.js.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../i18n/index.js", () => ({ t: (key) => key }));
vi.mock("./searchTab.js", () => ({ renderSearchTab: vi.fn() }));
vi.mock("../modules/router.js", () => ({ navigateTo: vi.fn() }));

const notesById = new Map();

vi.mock("../modules/storage.js", () => ({
  copyNote: vi.fn(),
  deleteNote: vi.fn(),
  deleteNotebook: vi.fn(),
  getAllNotebooks: vi.fn(() => Promise.resolve([])),
  getAllNotes: vi.fn(() => Promise.resolve([])),
  getDeletedNotebooks: vi.fn(() => Promise.resolve([])),
  getDeletedNotes: vi.fn(() => Promise.resolve([])),
  getNote: vi.fn((id) => Promise.resolve(notesById.get(id) ?? null)),
  getNotebook: vi.fn(),
  getNotesByNotebook: vi.fn(() => Promise.resolve([])),
  getQuickNotes: vi.fn(() => Promise.resolve([...notesById.values()])),
  getSetting: vi.fn(),
  moveNote: vi.fn(),
  purgeNote: vi.fn(),
  purgeNotebook: vi.fn(),
  restoreNote: vi.fn(),
  restoreNotebook: vi.fn(),
}));
vi.mock("../utils/icons.js", () => ({ getIcon: vi.fn(() => "") }));
vi.mock("../utils/noteRenderer.js", () => ({
  drawStroke: vi.fn(),
  getStrokeBounds: vi.fn(),
  getThemePalette: vi.fn(),
  renderNotePreview: vi.fn(),
  renderNoteSnapshot: vi.fn(),
}));
vi.mock("./modals.js", () => ({
  showConfirmDialog: vi.fn(),
  showEditNotebookModal: vi.fn(),
  showEditNoteModal: vi.fn(),
  showMoveCopyDialog: vi.fn(),
}));
vi.mock("./notebookCard.js", () => ({ renderNotebookCard: vi.fn() }));

function setQuickNote(note) {
  notesById.clear();
  notesById.set(note.id, note);
}

// Note previews are rendered on the fly rather than loaded from a stored
// thumbnail. On slow devices — the Nextcloud app especially — renderNoteSnapshot
// can take seconds, during which the card is blank. A spinner has to cover that
// gap, which means it must be present *before* rendering starts and must be
// cleared afterwards on every path, including failures.
describe("note preview loading spinner", () => {
  // overviewMode.js holds module-level state (the active tab, an incrementing
  // render token) and renderOverview's async tab render can still be in flight
  // when a test ends. Without a fresh module per test, that leaks across tests.
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = "";
  });

  // renderNotePreviews is internal; drive it through the public renderOverview
  // entry point so the real card markup and the real spinner lifecycle run.
  async function renderQuickNotesOverview() {
    const { renderOverview } = await import("./overviewMode.js");
    const container = document.createElement("div");
    document.body.appendChild(container);
    await renderOverview(container);
    return container;
  }

  // renderOverview defers renderNotePreviews to a requestAnimationFrame, so the
  // spinner's pre-render state is observable between those two points.
  function nextAnimationFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  async function settleAfterAnimationFrame() {
    await nextAnimationFrame();
    // Let renderNotePreviews' async work (getNote + renderNoteSnapshot) drain.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it("shows a spinner on the card before rendering has run", async () => {
    setQuickNote({ id: "n1", media: [], hasStrokes: true, modified: Date.now() });

    const container = await renderQuickNotesOverview();

    expect(container.querySelector(".note-preview-spinner")).not.toBeNull();
  });

  it("places the spinner outside .preview-scaler so the scaler's scale() transform does not shrink it", async () => {
    setQuickNote({ id: "n1", media: [], hasStrokes: true, modified: Date.now() });

    const container = await renderQuickNotesOverview();

    const spinner = container.querySelector(".note-preview-spinner");
    expect(spinner).not.toBeNull();
    expect(spinner.closest(".preview-scaler")).toBeNull();
    expect(spinner.closest(".note-card-preview")).not.toBeNull();
  });

  it("removes the spinner once rendering completes", async () => {
    setQuickNote({ id: "n1", media: [], hasStrokes: true, modified: Date.now() });

    const container = await renderQuickNotesOverview();
    await settleAfterAnimationFrame();

    expect(container.querySelector(".note-preview-spinner")).toBeNull();
  });

  it("removes the spinner even when rendering throws, so a failed card does not spin forever", async () => {
    const { renderNoteSnapshot } = await import("../utils/noteRenderer.js");
    renderNoteSnapshot.mockRejectedValueOnce(new Error("render failed"));
    setQuickNote({ id: "n1", media: [], hasStrokes: true, modified: Date.now() });

    const container = await renderQuickNotesOverview();
    await settleAfterAnimationFrame();

    expect(container.querySelector(".note-preview-spinner")).toBeNull();
  });

  it("clears every card's spinner when one card's render fails, rather than rejecting the whole batch", async () => {
    const { renderNoteSnapshot } = await import("../utils/noteRenderer.js");
    // First card to be rendered throws; the others must still be settled.
    renderNoteSnapshot.mockRejectedValueOnce(new Error("render failed"));
    notesById.clear();
    for (const id of ["n1", "n2", "n3"]) {
      notesById.set(id, { id, media: [], hasStrokes: true, modified: Date.now() });
    }

    const container = await renderQuickNotesOverview();
    expect(container.querySelectorAll(".note-preview-spinner")).toHaveLength(3);

    await settleAfterAnimationFrame();

    expect(container.querySelectorAll(".note-preview-spinner")).toHaveLength(0);
  });

  it("removes the spinner when the note body cannot be loaded", async () => {
    const { getNote } = await import("../modules/storage.js");
    getNote.mockResolvedValueOnce(null);
    setQuickNote({ id: "n1", media: [], hasStrokes: true, modified: Date.now() });

    const container = await renderQuickNotesOverview();
    await settleAfterAnimationFrame();

    expect(container.querySelector(".note-preview-spinner")).toBeNull();
  });

  it("shows no spinner on an empty note, which renders a placeholder instead of a canvas", async () => {
    setQuickNote({
      id: "n1",
      media: [],
      hasStrokes: false,
      hasContent: false,
      modified: Date.now(),
    });

    const container = await renderQuickNotesOverview();

    expect(container.querySelector(".note-preview-canvas")).toBeNull();
    expect(container.querySelector(".note-preview-spinner")).toBeNull();
  });
});
