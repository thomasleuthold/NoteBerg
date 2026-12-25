/**
 * src/components/NoteCanvas/mediaSave.nextcloud.test.js
 * The editor's media save on the Nextcloud app build (run by
 * `npm run test:nextcloud`): what it uploads to the note's media folder.
 *
 * A file never changes under its id (an edit such as a crop saves a new file),
 * so a save uploads only the files the folder does not hold yet. A note with
 * PDFs must not send them again each time an image moves (pdf_pages_design.md §3).
 *
 * And it removes files the note no longer refers to, except those an undo or
 * redo can bring back (pdf_pages_design.md D12).
 *
 * Real: storage.webdav.js against the mock Nextcloud server, the editor's
 * save (NoteCanvas._saveMediaChanges) and its undo history. The editor's DOM
 * parts are stand-ins.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockNextcloud } from "../../modules/__fixtures__/mockOcsServer.js";

vi.mock("../../modules/masterPassword.js", () => ({
  isAppUnlocked: vi.fn(() => false),
  getEncryptionKey: vi.fn(() => null),
}));
vi.mock("../../modules/autoRecognition.js", () => ({ forceRecognition: vi.fn() }));
vi.mock("../modals.js", () => ({
  showAlertDialog: vi.fn(),
  showConfirmDialog: vi.fn(),
  showProgressDialog: vi.fn(() => ({ update: vi.fn(), close: vi.fn() })),
}));
vi.mock("../../modules/pdfManager.js", () => ({ importPdf: vi.fn() }));
vi.mock("./VirtualScroller.js");
vi.mock("./CanvasRenderer.js");
vi.mock("./SpatialIndex.js");
vi.mock("./InputHandler.js");
vi.mock("./MediaManager.js");
vi.mock("./MediaOverlay.js");
vi.mock("./NoteToolbar.js");
vi.mock("./PdfTextLayerManager.js", () => ({ PdfTextLayerManager: class {} }));
vi.mock("./TextLayer.js", () => ({ TextLayer: class {} }));

const NB = "nb1";
const MEDIA = `/NoteBerg/notebooks/${NB}/notes/n1_media`;

// As pdfManager.importPdf makes them: every page holds its PDF's fileId
const page = (id, fileId, pageIndex, y) => ({
  id,
  type: "pdf-page",
  fileId,
  pageIndex,
  x: 0,
  y,
  width: 600,
  height: 800,
});
const image = (id, fileId, y) => ({ id, type: "image", fileId, x: 10, y, width: 50, height: 50 });

let nc;
let bob;
let storage;
let NoteCanvas;
let NoteVersioner;
let HistoryManager;
let DeleteMediaCommand;

/** The editor with note n1 open and these media items, as load() leaves it. */
async function openEditor(items) {
  const noteData = await storage.getNote("n1", { track: true });
  let live = items;
  const c = Object.create(NoteCanvas.prototype);
  Object.assign(c, {
    noteId: "n1",
    isInitialized: true,
    readOnly: false,
    noteData,
    mediaManager: {
      getItems: () => live,
      setItems: (next) => {
        live = next;
      },
    },
  });
  c.versions = new NoteVersioner();
  c.versions.adopt(noteData);
  c.historyManager = new HistoryManager();
  c.historyManager.setNoteCanvas(c);
  return c;
}

const uploads = (from) =>
  bob.requests
    .slice(from)
    .filter((r) => r.method === "PUT" && r.path.startsWith(`${MEDIA}/`))
    .map((r) => r.path.slice(MEDIA.length + 1).replace(/\.[^.]*$/, ""))
    .sort();

beforeEach(async () => {
  localStorage.clear();
  nc = new MockNextcloud();
  nc.addUser("bob", { displayName: "Bob Brown" });
  nc.sessionUser = "bob";
  bob = nc.dav("bob");
  vi.stubGlobal("fetch", (url, options) => nc.handleRequest(url, options));
  window.OC = {
    webroot: "",
    requestToken: "token",
    currentUser: "bob",
    getCurrentUser: () => ({ uid: "bob" }),
  };
  bob.seedNotebook(NB, { title: "Papers", modified: 1000 });
  bob.seedNote(NB, {
    id: "n1",
    notebookId: NB,
    title: "Paper",
    content: "",
    strokes: [],
    deletedStrokes: [],
    media: [page("a1", "pdfA", 1, 0), page("a2", "pdfA", 2, 800), image("i1", "img1", 100)],
    deletedMedia: [],
    pdfSource: "pdfA",
    modified: 1000,
    version: 1,
  });
  // What earlier saves uploaded
  bob.seedMedia(NB, "n1", "pdfA", { content: "%PDF-A" });
  bob.seedMedia(NB, "n1", "img1", { content: "PNG" });

  vi.resetModules();
  storage = await import("../../modules/storage.js");
  ({ NoteCanvas } = await import("./NoteCanvas.js"));
  ({ NoteVersioner } = await import("../../modules/noteVersions.js"));
  ({ HistoryManager } = await import("./HistoryManager.js"));
  ({ DeleteMediaCommand } = await import("./commands/index.js"));
  await storage.initStorage();
  await storage.getAllNotebooks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete window.OC;
});

describe("media save on the Nextcloud app", () => {
  it("moving an image uploads nothing: the PDF and the image are on the server", async () => {
    const stored = await storage.getNote("n1");
    const moved = stored.media.map((m) => (m.id === "i1" ? { ...m, y: 400 } : m));
    const canvas = await openEditor(moved);
    const from = bob.requests.length;

    await canvas._saveMediaChanges();

    expect(uploads(from)).toEqual([]);
    const saved = (await storage.getNote("n1")).media.find((m) => m.id === "i1");
    expect(saved.y).toBe(400);
  });

  it("pages added from a second PDF upload that PDF once, and nothing else", async () => {
    await storage.saveFile(new Blob(["%PDF-B"], { type: "application/pdf" }), "pdfB");
    const stored = await storage.getNote("n1");
    const canvas = await openEditor([
      ...stored.media,
      page("b1", "pdfB", 1, 1600),
      page("b2", "pdfB", 2, 2400),
    ]);
    const from = bob.requests.length;

    await canvas._saveMediaChanges();

    expect(uploads(from)).toEqual(["pdfB"]);
    // Nothing the note shows was removed as an orphan
    const names = [...bob.files.keys()].filter((p) => p.startsWith(`${MEDIA}/`));
    expect(names.map((p) => p.slice(MEDIA.length + 1).replace(/\.[^.]*$/, "")).sort()).toEqual([
      "img1",
      "pdfA",
      "pdfB",
    ]);
  });

  it("a file the server lost is uploaded again", async () => {
    bob.files.delete(`${MEDIA}/pdfA.bin`);
    await storage.saveFile(new Blob(["%PDF-A"], { type: "application/pdf" }), "pdfA");
    const canvas = await openEditor((await storage.getNote("n1")).media);
    const from = bob.requests.length;

    await canvas._saveMediaChanges();

    expect(uploads(from)).toEqual(["pdfA"]);
  });

  it("a deleted image keeps its file while undo can bring it back, and is whole after the undo", async () => {
    const stored = await storage.getNote("n1");
    const img = stored.media.find((m) => m.id === "i1");
    const canvas = await openEditor(stored.media.filter((m) => m.id !== "i1"));
    canvas.noteData.deletedMedia = [...canvas.noteData.deletedMedia, "i1"];
    canvas.historyManager.push(new DeleteMediaCommand([img]));

    await canvas._saveMediaChanges();
    expect(bob.files.has(`${MEDIA}/img1.bin`)).toBe(true);

    // The undo, as DeleteMediaCommand.undo leaves the note
    canvas.mediaManager.setItems([...canvas.mediaManager.getItems(), img]);
    canvas.noteData.deletedMedia = canvas.noteData.deletedMedia.filter((id) => id !== "i1");
    await canvas._saveMediaChanges();

    expect(bob.files.has(`${MEDIA}/img1.bin`)).toBe(true);
    expect(await storage.getFile("img1")).not.toBeNull();
  });

  it("a deleted image's file goes once no undo can reach it", async () => {
    const stored = await storage.getNote("n1");
    const canvas = await openEditor(stored.media.filter((m) => m.id !== "i1"));
    canvas.noteData.deletedMedia = [...canvas.noteData.deletedMedia, "i1"];

    await canvas._saveMediaChanges();

    expect(bob.files.has(`${MEDIA}/img1.bin`)).toBe(false);
  });
});
