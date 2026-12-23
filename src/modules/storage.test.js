/**
 * src/modules/storage.test.js
 * Unit tests for moveNote, copyNote, and clearNoteMoveFlag.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShareRestrictedError } from "./sharing/shareRestrictions.js";
import {
  checkFileExists,
  clearAllData,
  clearNoteMoveFlag,
  copyNote,
  createNote,
  createNotebook,
  deleteFile,
  deleteNote,
  deleteNoteBase,
  deleteNotebook,
  discardLocalChanges,
  fixCorruptedNotes,
  generateId,
  getAllNotebooks,
  getAllNotebooksForSync,
  getAllNoteMetadataForSync,
  getAllNotes,
  getAllNotesForSync,
  getDeletedNotebooks,
  getDeletedNotes,
  getFile,
  getFileStats,
  getNote,
  getNoteBase,
  getNoteIndex,
  getNotesByNotebook,
  getQuickNotes,
  getRawNote,
  getSetting,
  getStorageStats,
  getStorageVersion,
  initStorage,
  isLocalEncryptionEnabled,
  moveNote,
  permanentlyDeleteNote,
  permanentlyDeleteNotebook,
  permanentlyDeleteNotesInNotebook,
  purgeLocalData,
  purgeNote,
  purgeNotebook,
  resetSyncState,
  restoreNote,
  restoreNotebook,
  saveFile,
  saveNote,
  setNoteBase,
  setSetting,
  setStorageVersion,
  updateNote,
  updateNotebook,
  updateNoteEtag,
} from "./storage.js";

// ── Multi-store in-memory DB mock ─────────────────────────────────────────────
// Schema v4 has two note stores: "notes" (index) and "noteContent" (payload).
// We simulate both with separate Maps.

const stores = {
  notes: new Map(),
  noteContent: new Map(),
  noteBase: new Map(),
  notebooks: new Map(),
  files: new Map(),
  settings: new Map(),
};
const fileStore = new Map();

// Records are cloned on write, as IndexedDB does. Blob values are carried over
// by reference instead: jsdom's structuredClone degrades a Blob to a plain
// object (losing .type and .text()), whereas real IndexedDB stores Blobs
// faithfully — cloning them here would model the wrong external behaviour.
function cloneRecord(record) {
  const blobs = [];
  for (const [key, value] of Object.entries(record)) {
    if (Object.prototype.toString.call(value) === "[object Blob]") blobs.push([key, value]);
  }
  if (blobs.length === 0) return structuredClone(record);
  const withoutBlobs = { ...record };
  for (const [key] of blobs) delete withoutBlobs[key];
  const cloned = structuredClone(withoutBlobs);
  for (const [key, value] of blobs) cloned[key] = value;
  return cloned;
}

// IndexedDB rejects a key that is not a valid key (null, undefined) with a
// DataError, where a Map would just answer undefined
function validKey(id) {
  if (id === null || id === undefined) {
    return Promise.reject(new DOMException("No key or key range specified.", "DataError"));
  }
  return null;
}

vi.mock("idb", () => ({
  openDB: vi.fn(() => {
    // Per-transaction objectStore: writes go directly into stores
    // Cursor over a snapshot of the store, one record per step, as IndexedDB does.
    function makeCursor(values, i) {
      if (i >= values.length) return null;
      return { value: values[i], continue: () => Promise.resolve(makeCursor(values, i + 1)) };
    }
    function makeTxStore(name) {
      return {
        get: vi.fn((id) => validKey(id) ?? Promise.resolve(stores[name]?.get(id) ?? null)),
        put: vi.fn((record) => {
          if (stores[name]) stores[name].set(record.id ?? record.key, cloneRecord(record));
          return Promise.resolve();
        }),
        delete: vi.fn((id) => {
          stores[name]?.delete(id);
          return Promise.resolve();
        }),
        getAll: vi.fn(() => Promise.resolve([...(stores[name]?.values() ?? [])])),
        getAllKeys: vi.fn(() => Promise.resolve([...(stores[name]?.keys() ?? [])])),
        openCursor: vi.fn(() =>
          Promise.resolve(makeCursor([...(stores[name]?.values() ?? [])], 0)),
        ),
      };
    }
    return Promise.resolve({
      get: vi.fn(
        (storeName, id) => validKey(id) ?? Promise.resolve(stores[storeName]?.get(id) ?? null),
      ),
      put: vi.fn((storeName, record) => {
        if (stores[storeName]) stores[storeName].set(record.id ?? record.key, cloneRecord(record));
        return Promise.resolve();
      }),
      delete: vi.fn((storeName, id) => {
        stores[storeName]?.delete(id);
        return Promise.resolve();
      }),
      clear: vi.fn((storeName) => {
        stores[storeName]?.clear();
        return Promise.resolve();
      }),
      getAll: vi.fn((storeName) => Promise.resolve([...(stores[storeName]?.values() ?? [])])),
      getAllKeys: vi.fn((storeName) => Promise.resolve([...(stores[storeName]?.keys() ?? [])])),
      getAllFromIndex: vi.fn((storeName, _index, value) =>
        Promise.resolve(
          [...(stores[storeName]?.values() ?? [])].filter((r) => r.notebookId === value),
        ),
      ),
      count: vi.fn((storeName, id) => Promise.resolve(stores[storeName]?.has(id) ? 1 : 0)),
      transaction: vi.fn((storeNames) => {
        const storeMap = {};
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        for (const n of names) storeMap[n] = makeTxStore(n);
        return {
          objectStore: vi.fn((name) => storeMap[name] ?? makeTxStore(name)),
          store: storeMap[names[0]],
          done: Promise.resolve(),
        };
      }),
    });
  }),
}));

// Mocks for the encryption fail-closed tests. _encryptContent dynamically imports
// these inside storage.js, so vi.mock intercepts them. Default state: app unlocked.
let _appUnlocked = true;
vi.mock("./masterPassword.js", () => ({
  isAppUnlocked: vi.fn(() => _appUnlocked),
  getEncryptionKey: vi.fn(() => ({ type: "secret" })),
}));
vi.mock("./encryption.js", () => ({
  encryptObject: vi.fn(async (obj) => ({ data: `enc:${JSON.stringify(obj)}`, iv: "iv" })),
  decryptObject: vi.fn(async (blob) => {
    if (blob && typeof blob === "object" && typeof blob.data === "string") {
      const prefix = "enc:";
      const raw = blob.data.startsWith(prefix) ? blob.data.slice(prefix.length) : blob.data;
      try {
        return JSON.parse(raw);
      } catch (_e) {
        return raw;
      }
    }
    return blob;
  }),
}));

// Minimal mocks for helpers used by copyNote
vi.mock("./storage.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // Override file helpers so we don't need a real file store
    getFile: vi.fn((id) => Promise.resolve(fileStore.get(id) ?? null)),
    saveFile: vi.fn((blob) => {
      const newId = `file-${Math.random().toString(36).slice(2)}`;
      fileStore.set(newId, blob);
      return Promise.resolve(newId);
    }),
  };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeNote(overrides = {}) {
  return {
    id: "note-1",
    notebookId: "nb-a",
    title: "Test note",
    strokes: [],
    media: [],
    pdfSource: null,
    version: 1,
    synced: true,
    lastSyncedEtag: "etag-abc",
    modified: 1000,
    ...overrides,
  };
}

/**
 * Seed both "notes" and "noteContent" stores for a given note.
 * splitNote puts index fields in "notes" and content fields in "noteContent".
 */
function seedNote(note) {
  // Index fields (matches INDEX_FIELDS set in storage.js)
  const index = {
    id: note.id,
    notebookId: note.notebookId ?? null,
    title: note.title,
    created: note.created ?? 1000,
    modified: note.modified ?? 1000,
    version: note.version ?? 1,
    synced: note.synced ?? true,
    lastSyncedEtag: note.lastSyncedEtag ?? null,
    deleted: note.deleted ?? false,
    purged: note.purged,
    previousNotebookId: note.previousNotebookId,
    encrypted: note.encrypted ?? false,
    background: note.background ?? "none",
    formatVersion: note.formatVersion ?? 1,
    tags: note.tags ?? [],
    hasStrokes: Array.isArray(note.strokes) ? note.strokes.length > 0 : false,
    hasContent: typeof note.content === "string" ? note.content.trim().length > 0 : false,
    media: Array.isArray(note.media)
      ? note.media.map(({ id, name, type, size, deleted }) => ({ id, name, type, size, deleted }))
      : [],
  };
  // Content fields
  const content = {
    id: note.id,
    content: note.content ?? "",
    strokes: note.strokes ?? [],
    deletedStrokes: note.deletedStrokes ?? [],
    media: note.media ?? [],
    deletedMedia: note.deletedMedia ?? [],
    recordings: note.recordings ?? [],
    tasks: note.tasks ?? [],
    recognition: note.recognition ?? null,
    penPresets: note.penPresets ?? null,
    pdfSource: note.pdfSource ?? null,
    // Version bookkeeping (DESIGN §10.7), stored with the content
    ...(note.tombstones ? { tombstones: note.tombstones } : {}),
    ...(note.shifts ? { shifts: note.shifts } : {}),
    ...(note.fieldVersions ? { fieldVersions: note.fieldVersions } : {}),
  };
  stores.notes.set(note.id, index);
  stores.noteContent.set(note.id, content);
}

/** Seed a blob into the local "files" store and return its id. */
function seedFile(id) {
  stores.files.set(id, { id, data: new Blob(["x"]), type: "application/octet-stream" });
  return id;
}

// Seed the in-memory stores before each test
beforeEach(async () => {
  for (const s of Object.values(stores)) s.clear();
  fileStore.clear();
  vi.clearAllMocks();
  _appUnlocked = true;

  // initStorage sets db internally — trigger it once
  const { initStorage } = await import("./storage.js");
  await initStorage();
});

// ── moveNote ──────────────────────────────────────────────────────────────────

describe("moveNote", () => {
  it("updates notebookId and sets previousNotebookId", async () => {
    seedNote(makeNote());

    await moveNote("note-1", "nb-b");

    const updated = stores.notes.get("note-1");
    expect(updated.notebookId).toBe("nb-b");
    expect(updated.previousNotebookId).toBe("nb-a");
  });

  it("marks note as unsynced and bumps version", async () => {
    seedNote(makeNote({ version: 3, synced: true }));

    await moveNote("note-1", "nb-b");

    const updated = stores.notes.get("note-1");
    expect(updated.synced).toBe(false);
    expect(updated.version).toBe(4);
    expect(updated.lastSyncedEtag).toBeNull();
  });

  it("is a no-op when source and target notebook are the same", async () => {
    seedNote(makeNote({ notebookId: "nb-a", version: 1 }));

    await moveNote("note-1", "nb-a");

    const note = stores.notes.get("note-1");
    expect(note.version).toBe(1); // unchanged
  });

  it("treats undefined notebookId as null (quick notes) when comparing", async () => {
    seedNote(makeNote({ notebookId: undefined }));

    // Moving from undefined → null is a no-op (same semantic meaning)
    await moveNote("note-1", null);

    const note = stores.notes.get("note-1");
    expect(note.version).toBe(1); // unchanged
  });

  it("moves note to quick notes (null target)", async () => {
    seedNote(makeNote({ notebookId: "nb-a" }));

    await moveNote("note-1", null);

    const updated = stores.notes.get("note-1");
    expect(updated.notebookId).toBeNull();
    expect(updated.previousNotebookId).toBe("nb-a");
  });

  it("throws when note does not exist", async () => {
    await expect(moveNote("missing-id", "nb-b")).rejects.toThrow("Note not found");
  });
});

// ── copyNote ──────────────────────────────────────────────────────────────────

describe("copyNote", () => {
  it("creates a new note with a different id", async () => {
    seedNote(makeNote());

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.id).not.toBe("note-1");
    expect(stores.notes.has(copied.id)).toBe(true);
  });

  it("sets the target notebookId on the copy", async () => {
    seedNote(makeNote({ notebookId: "nb-a" }));

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.notebookId).toBe("nb-b");
  });

  it("leaves the original note unchanged", async () => {
    const original = makeNote();
    seedNote(original);

    await copyNote("note-1", "nb-b");

    const still = stores.notes.get("note-1");
    expect(still.notebookId).toBe("nb-a");
    expect(still.id).toBe("note-1");
  });

  it("resets sync state and version on the copy", async () => {
    seedNote(makeNote({ version: 5, synced: true, lastSyncedEtag: "etag-xyz" }));

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.synced).toBe(false);
    expect(copied.version).toBe(1);
    expect(copied.lastSyncedEtag).toBeNull();
  });

  it("does not carry previousNotebookId onto the copy", async () => {
    seedNote(makeNote({ previousNotebookId: "nb-old" }));

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.previousNotebookId).toBeUndefined();
  });

  it("preserves media items (blob not in fileStore — fallback keeps original fileId)", async () => {
    // In the test environment, getFile returns null (mock default), so copyNote
    // falls back to keeping the original fileId rather than creating a new one.
    seedNote(makeNote({ media: [{ fileId: "file-orig", type: "image" }] }));

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.media).toHaveLength(1);
    // Original fileId is preserved when blob cannot be fetched (fallback path)
    expect(copied.media[0].fileId).toBe("file-orig");
  });

  it("copies an imported PDF once, keeping its pages on the copied file", async () => {
    seedFile("pdf-1");
    const pages = [0, 1, 2].map((i) => ({
      id: `p${i}`,
      type: "pdf-page",
      fileId: "pdf-1",
      pageIndex: i,
    }));
    seedNote(makeNote({ pdfSource: "pdf-1", media: pages }));

    const copied = await copyNote("note-1", "nb-b");

    // The original and one copy, not one per page
    expect(stores.files.size).toBe(2);
    expect(copied.pdfSource).not.toBe("pdf-1");
    expect(stores.files.has(copied.pdfSource)).toBe(true);
    expect(copied.media.map((m) => m.fileId)).toEqual([
      copied.pdfSource,
      copied.pdfSource,
      copied.pdfSource,
    ]);
  });

  it("copies every PDF file of a note with pages from several files, each once", async () => {
    seedFile("pdf-1");
    seedFile("pdf-2");
    const page = (id, fileId, pageIndex) => ({ id, type: "pdf-page", fileId, pageIndex });
    seedNote(
      makeNote({
        pdfSource: "pdf-1",
        media: [page("p1", "pdf-1", 1), page("p2", "pdf-2", 1), page("p3", "pdf-1", 2)],
      }),
    );

    const copied = await copyNote("note-1", "nb-b");

    // Two originals and two copies
    expect(stores.files.size).toBe(4);
    const [a, b, c] = copied.media.map((m) => m.fileId);
    expect(a).toBe(copied.pdfSource);
    expect(c).toBe(a);
    expect(b).not.toBe(a);
    for (const id of [a, b]) {
      expect(["pdf-1", "pdf-2"]).not.toContain(id);
      expect(stores.files.has(id)).toBe(true);
    }
  });

  it("copies a note with a blank page, which has no file", async () => {
    seedFile("pdf-1");
    seedNote(
      makeNote({
        pdfSource: "pdf-1",
        media: [
          { id: "p1", type: "pdf-page", fileId: "pdf-1", pageIndex: 1, y: 0 },
          { id: "p2", type: "pdf-page", blank: true, fileId: null, pageIndex: null, y: 1000 },
        ],
      }),
    );

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.media[1]).toMatchObject({ id: "p2", blank: true, fileId: null });
    expect(copied.media[0].fileId).toBe(copied.pdfSource);
    expect(stores.files.size).toBe(2);
  });

  it("copies all media item metadata onto the copy", async () => {
    seedNote(
      makeNote({
        media: [{ fileId: "file-1", type: "image", x: 10, y: 20, width: 100, height: 80 }],
      }),
    );

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.media[0]).toMatchObject({ type: "image", x: 10, y: 20, width: 100, height: 80 });
  });

  it("throws when source note does not exist", async () => {
    await expect(copyNote("ghost", "nb-b")).rejects.toThrow("Note not found");
  });
});

// ── updateNote ────────────────────────────────────────────────────────────────

describe("updateNote", () => {
  it("applies the updates and bumps version", async () => {
    seedNote(makeNote({ title: "Old title", version: 2 }));

    await updateNote("note-1", { title: "New title" });

    const updated = stores.notes.get("note-1");
    expect(updated.title).toBe("New title");
    expect(updated.version).toBe(3);
  });

  it("marks note as unsynced", async () => {
    seedNote(makeNote({ synced: true }));

    await updateNote("note-1", { title: "Changed" });

    expect(stores.notes.get("note-1").synced).toBe(false);
  });

  it("updates the modified timestamp", async () => {
    const before = Date.now();
    seedNote(makeNote({ modified: 0 }));

    await updateNote("note-1", { title: "Changed" });

    expect(stores.notes.get("note-1").modified).toBeGreaterThanOrEqual(before);
  });

  it("dispatches a datachange event", async () => {
    seedNote(makeNote());
    const events = [];
    window.addEventListener("datachange", (e) => events.push(e));

    await updateNote("note-1", { title: "Changed" });

    expect(events).toHaveLength(1);
    expect(events[0].detail.noteId).toBe("note-1");
    window.removeEventListener("datachange", events[0]);
  });

  it("throws when note does not exist", async () => {
    await expect(updateNote("ghost", { title: "X" })).rejects.toThrow("Note not found");
  });

  // DESIGN §10.7: fields take the value with the larger stamp, so a rename made
  // outside the editor is stamped here; the version bookkeeping is merged
  it("stamps a renamed title above the stamp it replaces", async () => {
    seedNote(makeNote({ fieldVersions: { title: "000000001-000-other" } }));
    await updateNote("note-1", { title: "Renamed" });
    const stored = stores.noteContent.get("note-1");
    expect(stored.fieldVersions.title > "000000001-000-other").toBe(true);
  });

  it("merges deletion stamps and shifts with the stored ones instead of replacing them", async () => {
    seedNote(makeNote({ tombstones: { a: "t2" }, shifts: [{ v: "s1", y: 0, delta: 1 }] }));
    await updateNote("note-1", {
      tombstones: { a: "t1", b: "t1" },
      shifts: [{ v: "s2", y: 0, delta: 1 }],
    });
    const stored = stores.noteContent.get("note-1");
    expect(stored.tombstones).toEqual({ a: "t2", b: "t1" });
    expect(stored.shifts.map((s) => s.v)).toEqual(["s1", "s2"]);
  });
});

// ── updateNotebook ────────────────────────────────────────────────────────────

function makeNotebook(overrides = {}) {
  return {
    id: "nb-1",
    title: "Test Notebook",
    description: "",
    color: "#3b82f6",
    version: 1,
    synced: true,
    modified: 1000,
    ...overrides,
  };
}

function seedNotebook(notebook) {
  stores.notebooks.set(notebook.id, structuredClone(notebook));
}

describe("updateNotebook", () => {
  it("applies updates and bumps version", async () => {
    seedNotebook(makeNotebook({ title: "Old", version: 1 }));

    await updateNotebook("nb-1", { title: "New", color: "#ef4444" });

    const updated = stores.notebooks.get("nb-1");
    expect(updated.title).toBe("New");
    expect(updated.color).toBe("#ef4444");
    expect(updated.version).toBe(2);
  });

  it("marks notebook as unsynced", async () => {
    seedNotebook(makeNotebook({ synced: true }));

    await updateNotebook("nb-1", { title: "Changed" });

    expect(stores.notebooks.get("nb-1").synced).toBe(false);
  });

  it("updates the modified timestamp", async () => {
    const before = Date.now();
    seedNotebook(makeNotebook({ modified: 0 }));

    await updateNotebook("nb-1", { title: "Changed" });

    expect(stores.notebooks.get("nb-1").modified).toBeGreaterThanOrEqual(before);
  });

  it("dispatches a datachange event", async () => {
    seedNotebook(makeNotebook());
    const events = [];
    window.addEventListener("datachange", (e) => events.push(e));

    await updateNotebook("nb-1", { title: "Changed" });

    expect(events).toHaveLength(1);
    expect(events[0].detail.notebookId).toBe("nb-1");
    window.removeEventListener("datachange", events[0]);
  });

  it("throws when notebook does not exist", async () => {
    await expect(updateNotebook("ghost", { title: "X" })).rejects.toThrow("Notebook not found");
  });
});

// ── resetSyncState ────────────────────────────────────────────────────────────

describe("resetSyncState", () => {
  it("makes every own note count as not yet uploaded, and forgets the etags of the old server", async () => {
    seedNote(
      makeNote({ id: "a", synced: true, lastSyncedEtag: "etag-a", modified: 1000, version: 4 }),
    );
    seedNote(makeNote({ id: "b", synced: true, lastSyncedEtag: "etag-b", deleted: true }));
    seedNote(makeNote({ id: "c", synced: true, lastSyncedEtag: "etag-c", purged: true }));

    await resetSyncState();

    for (const id of ["a", "b", "c"]) {
      expect(stores.notes.get(id).synced).toBe(false);
      expect(stores.notes.get(id).lastSyncedEtag).toBeNull();
    }
  });

  it("leaves what the user wrote alone: content, title, timestamps and version", async () => {
    seedNote(makeNote({ id: "a", title: "Keep me", modified: 1234, version: 7 }));

    await resetSyncState();

    const note = stores.notes.get("a");
    expect(note.title).toBe("Keep me");
    expect(note.modified).toBe(1234);
    expect(note.version).toBe(7);
  });

  // Review 2026-12-02, #4: a move made before the switch made the new server's
  // first sync delete at, and write a move tombstone into, a notebook it never had
  it("forgets a move not yet synced: on the new server the note never lived at its old place", async () => {
    // moved locally after its last sync (still marked synced at the new place's etag),
    // moved while never uploaded, and moved out of the quick notes (old place null)
    seedNote(
      makeNote({
        id: "moved",
        notebookId: "nb-2",
        previousNotebookId: "nb-1",
        synced: false,
        lastSyncedEtag: "etag-m",
      }),
    );
    seedNote(
      makeNote({
        id: "moved-new",
        notebookId: "nb-2",
        previousNotebookId: "nb-1",
        synced: false,
        lastSyncedEtag: null,
      }),
    );
    seedNote(
      makeNote({
        id: "from-quick",
        notebookId: "nb-2",
        previousNotebookId: null,
        synced: false,
        lastSyncedEtag: null,
      }),
    );

    await resetSyncState();

    for (const id of ["moved", "moved-new", "from-quick"]) {
      const note = stores.notes.get(id);
      expect(note.previousNotebookId, id).toBeUndefined();
      expect(note.notebookId, id).toBe("nb-2");
      expect(note.synced, id).toBe(false);
    }
  });

  it("does the same for notebooks", async () => {
    seedNotebook(makeNotebook({ id: "nb-1", synced: true, lastSyncedEtag: "etag-nb" }));

    await resetSyncState();

    expect(stores.notebooks.get("nb-1").synced).toBe(false);
    expect(stores.notebooks.get("nb-1").lastSyncedEtag).toBeNull();
  });

  it("does not touch a notebook shared by someone else, or the notes in it (they belong to Nextcloud)", async () => {
    seedNotebook(
      makeNotebook({ id: "nb-shared", origin: "shared", synced: true, lastSyncedEtag: "etag-s" }),
    );
    seedNote(
      makeNote({
        id: "in-shared",
        notebookId: "nb-shared",
        synced: true,
        lastSyncedEtag: "etag-in",
      }),
    );
    seedNote(makeNote({ id: "own", notebookId: null, synced: true, lastSyncedEtag: "etag-own" }));

    await resetSyncState();

    expect(stores.notebooks.get("nb-shared").synced).toBe(true);
    expect(stores.notebooks.get("nb-shared").lastSyncedEtag).toBe("etag-s");
    expect(stores.notes.get("in-shared").synced).toBe(true);
    expect(stores.notes.get("in-shared").lastSyncedEtag).toBe("etag-in");
    expect(stores.notes.get("own").synced).toBe(false);
  });

  it("can be run again without changing anything", async () => {
    seedNote(makeNote({ id: "a" }));
    await resetSyncState();
    const once = structuredClone(stores.notes.get("a"));
    await resetSyncState();
    expect(stores.notes.get("a")).toEqual(once);
  });

  it("does nothing with nothing stored", async () => {
    await expect(resetSyncState()).resolves.toBeUndefined();
  });

  it("drops merge baselines (noteBase) for own notes while keeping shared ones", async () => {
    seedNotebook(makeNotebook({ id: "nb-shared", origin: "shared", synced: true }));
    seedNote(makeNote({ id: "own", notebookId: null, synced: true, lastSyncedEtag: "e1" }));
    seedNote(
      makeNote({ id: "in-shared", notebookId: "nb-shared", synced: true, lastSyncedEtag: "e2" }),
    );
    stores.noteBase.set("own", { id: "own", content: "<p>old</p>", encrypted: false });
    stores.noteBase.set("in-shared", { id: "in-shared", content: "<p>keep</p>", encrypted: false });

    await resetSyncState();

    expect(stores.noteBase.has("own")).toBe(false);
    expect(stores.noteBase.has("in-shared")).toBe(true);
  });
});

// ── updateNoteEtag ────────────────────────────────────────────────────────────

describe("updateNoteEtag", () => {
  it("updates etag and marks synced when no expectedModified is given", async () => {
    seedNote(makeNote({ synced: false, lastSyncedEtag: "old", modified: 1000 }));

    await updateNoteEtag("note-1", "new-etag");

    const updated = stores.notes.get("note-1");
    expect(updated.lastSyncedEtag).toBe("new-etag");
    expect(updated.synced).toBe(true);
  });

  it("marks synced when the note was not modified during sync", async () => {
    seedNote(makeNote({ synced: false, modified: 1000 }));

    await updateNoteEtag("note-1", "new-etag", 1000);

    expect(stores.notes.get("note-1").synced).toBe(true);
  });

  it("does NOT mark synced when the note was modified during sync", async () => {
    // The note was uploaded with modified=1000, but the user edited it while the
    // upload was in flight (modified is now 2000, synced=false). Flipping synced
    // to true would mask the edit and it would never be uploaded.
    seedNote(makeNote({ synced: false, modified: 2000 }));

    await updateNoteEtag("note-1", "new-etag", 1000);

    const updated = stores.notes.get("note-1");
    expect(updated.lastSyncedEtag).toBe("new-etag"); // etag still updated
    expect(updated.synced).toBe(false); // edit-pending flag preserved
  });

  it("is a no-op when the note does not exist", async () => {
    await expect(updateNoteEtag("missing", "etag", 1000)).resolves.toBeUndefined();
  });

  it("clears the restore marker once the restored version has been uploaded", async () => {
    // A backup restore stamps restoredAt so sync uploads the note as-is instead
    // of merging the server copy in. Once that upload lands the note is an
    // ordinary note again.
    seedNote(makeNote({ synced: false, modified: 1000 }));
    stores.notes.get("note-1").restoredAt = 999;

    await updateNoteEtag("note-1", "new-etag", 1000);

    expect(stores.notes.get("note-1").synced).toBe(true);
    expect(stores.notes.get("note-1")).not.toHaveProperty("restoredAt");
  });

  it("keeps the restore marker while the note is still pending upload", async () => {
    seedNote(makeNote({ synced: false, modified: 2000 }));
    stores.notes.get("note-1").restoredAt = 999;

    await updateNoteEtag("note-1", "new-etag", 1000);

    expect(stores.notes.get("note-1").synced).toBe(false);
    expect(stores.notes.get("note-1").restoredAt).toBe(999);
  });
});

describe("restoredAt on save", () => {
  it("lives on the index, where the sync classifier reads it, not in content", async () => {
    await saveNote({ ...makeNote(), restoredAt: 7 });

    expect(stores.notes.get("note-1").restoredAt).toBe(7);
    expect(stores.noteContent.get("note-1")).not.toHaveProperty("restoredAt");
  });
});

describe("getFileStats", () => {
  it("sums recorded sizes, falling back to the payload for records written without one", async () => {
    stores.files.set("new", { id: "new", data: new Blob(["abcdef"]), size: 6 });
    stores.files.set("legacy-blob", { id: "legacy-blob", data: new Blob(["ab"]) });
    stores.files.set("legacy-buffer", { id: "legacy-buffer", data: new ArrayBuffer(3) });

    expect(await getFileStats()).toEqual({ count: 3, bytes: 11 });
  });

  it("reports an empty store as zero", async () => {
    expect(await getFileStats()).toEqual({ count: 0, bytes: 0 });
  });
});

// ── clearNoteMoveFlag ─────────────────────────────────────────────────────────

describe("clearNoteMoveFlag", () => {
  it("removes previousNotebookId from the note", async () => {
    seedNote(makeNote({ previousNotebookId: "nb-old" }));

    await clearNoteMoveFlag("note-1");

    const updated = stores.notes.get("note-1");
    expect(updated.previousNotebookId).toBeUndefined();
  });

  it("does not modify version, synced, or modified", async () => {
    seedNote(makeNote({ previousNotebookId: "nb-old", version: 7, synced: true }));

    await clearNoteMoveFlag("note-1");

    const updated = stores.notes.get("note-1");
    expect(updated.version).toBe(7);
    expect(updated.synced).toBe(true);
  });

  it("is a no-op when the note does not exist", async () => {
    // Should not throw
    await expect(clearNoteMoveFlag("missing")).resolves.toBeUndefined();
  });
});

// ── Encryption fail-closed ──────────────────────────────────────────────────────
// When local encryption is enabled, a save must never persist plaintext content.
// If we cannot encrypt (app locked, or a crypto error), the save must abort.

describe("encryption fail-closed", () => {
  beforeEach(() => {
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });
  });

  it("encrypts content when enabled and unlocked", async () => {
    seedNote(makeNote({ content: "secret" }));
    _appUnlocked = true;

    await updateNote("note-1", { content: "secret text" });

    const content = stores.noteContent.get("note-1");
    expect(typeof content.content).toBe("object");
    expect(content.content.iv).toBe("iv");
    expect(stores.notes.get("note-1").encrypted).toBe(true);
  });

  it("aborts the save when the app is locked (does not write plaintext)", async () => {
    seedNote(makeNote({ content: "secret" }));
    const before = structuredClone(stores.noteContent.get("note-1"));
    _appUnlocked = false;

    await expect(updateNote("note-1", { content: "new secret" })).rejects.toThrow(/locked/);

    // Stored content unchanged — no plaintext "new secret" persisted
    expect(stores.noteContent.get("note-1")).toEqual(before);
  });

  it("aborts the save when encryption throws (does not write plaintext)", async () => {
    seedNote(makeNote({ content: "secret" }));
    _appUnlocked = true;
    const { encryptObject } = await import("./encryption.js");
    encryptObject.mockRejectedValueOnce(new Error("crypto boom"));

    await expect(updateNote("note-1", { content: "new secret" })).rejects.toThrow(/save aborted/);
  });
});

// ── purgeNote blob cleanup ──────────────────────────────────────────────────────
// Purging a note must delete ALL its local blobs: media, pdfSource, recordings.

describe("purgeNote blob cleanup", () => {
  it("deletes media, pdfSource, and recording blobs from the files store", async () => {
    seedFile("media-1");
    seedFile("pdf-1");
    seedFile("rec-1");
    seedNote(
      makeNote({
        media: [{ id: "m1", fileId: "media-1", type: "image" }],
        pdfSource: "pdf-1",
        recordings: [{ id: "r1", fileId: "rec-1", name: "clip" }],
      }),
    );

    await purgeNote("note-1");

    expect(stores.files.has("media-1")).toBe(false);
    expect(stores.files.has("pdf-1")).toBe(false);
    expect(stores.files.has("rec-1")).toBe(false);
  });

  it("removes the content record and leaves a purged stub", async () => {
    seedNote(makeNote());

    await purgeNote("note-1");

    expect(stores.noteContent.has("note-1")).toBe(false);
    expect(stores.notes.get("note-1").purged).toBe(true);
  });
});

// ── copyNote recording blobs ────────────────────────────────────────────────────

describe("copyNote recording blobs", () => {
  it("deep-copies recording blobs to new fileIds", async () => {
    seedFile("rec-orig");
    seedNote(makeNote({ recordings: [{ id: "r1", fileId: "rec-orig", name: "clip" }] }));

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.recordings).toHaveLength(1);
    // New blob created, original fileId not shared
    expect(copied.recordings[0].fileId).not.toBe("rec-orig");
    expect(stores.files.has(copied.recordings[0].fileId)).toBe(true);
    // Original blob untouched
    expect(stores.files.has("rec-orig")).toBe(true);
  });

  it("keeps the original fileId when the blob is missing (fallback)", async () => {
    seedNote(makeNote({ recordings: [{ id: "r1", fileId: "rec-gone", name: "clip" }] }));

    const copied = await copyNote("note-1", "nb-b");

    expect(copied.recordings[0].fileId).toBe("rec-gone");
  });
});

// ── purgeLocalData / clearAllData clear the files store ──────────────────────────

describe("purgeLocalData", () => {
  it("clears the files (blob) store along with notes and notebooks", async () => {
    seedFile("blob-1");
    seedNote(makeNote());
    seedNotebook(makeNotebook());

    await purgeLocalData();

    expect(stores.files.size).toBe(0);
    expect(stores.notes.size).toBe(0);
    expect(stores.noteContent.size).toBe(0);
    expect(stores.notebooks.size).toBe(0);
  });

  it("keeps the settings store (credentials / encryption config)", async () => {
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });

    await purgeLocalData();

    expect(stores.settings.has("encrypt_local_data")).toBe(true);
  });
});

describe("clearAllData", () => {
  it("clears the files store too", async () => {
    seedFile("blob-1");
    seedNote(makeNote());

    await clearAllData();

    expect(stores.files.size).toBe(0);
    expect(stores.noteContent.size).toBe(0);
  });
});

// ── generateId ────────────────────────────────────────────────────────────────

describe("generateId", () => {
  it("produces a valid-looking UUID via crypto.randomUUID", () => {
    const id = generateId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it("falls back to crypto.getRandomValues when randomUUID is unavailable", () => {
    const original = crypto.randomUUID;
    // Remove randomUUID to force the getRandomValues fallback path
    // eslint-disable-next-line no-param-reassign
    crypto.randomUUID = undefined;
    try {
      const id = generateId();
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(10);
      expect(id).toContain("-");
    } finally {
      crypto.randomUUID = original;
    }
  });

  it("falls back to Math.random when crypto is entirely unavailable", () => {
    // `crypto` is a getter-only global in this environment; vi.stubGlobal
    // replaces it safely and vi.unstubAllGlobals() restores it afterwards.
    vi.stubGlobal("crypto", undefined);
    try {
      const id = generateId();
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("falls through to getRandomValues when randomUUID throws", () => {
    const original = crypto.randomUUID;
    crypto.randomUUID = () => {
      throw new Error("not supported in this context");
    };
    try {
      const id = generateId();
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(10);
    } finally {
      crypto.randomUUID = original;
    }
  });
});

// ── Notebook CRUD ────────────────────────────────────────────────────────────

describe("createNotebook", () => {
  it("creates a notebook with defaults and dispatches notebook-created", async () => {
    const events = [];
    window.addEventListener("notebook-created", (e) => events.push(e));

    const nb = await createNotebook({ title: "My Notebook" });

    expect(nb.title).toBe("My Notebook");
    expect(nb.description).toBe("");
    expect(nb.color).toBe("#3b82f6");
    expect(nb.version).toBe(1);
    expect(nb.synced).toBe(false);
    expect(nb.deleted).toBe(false);
    expect(stores.notebooks.has(nb.id)).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0].detail.notebookId).toBe(nb.id);
    window.removeEventListener("notebook-created", events[0]);
  });

  it("honors provided description and color", async () => {
    const nb = await createNotebook({ title: "X", description: "desc", color: "#ff0000" });
    expect(nb.description).toBe("desc");
    expect(nb.color).toBe("#ff0000");
  });
});

describe("getAllNotebooks", () => {
  it("filters out deleted notebooks and sorts by modified desc", async () => {
    seedNotebook(makeNotebook({ id: "nb-1", modified: 100 }));
    seedNotebook(makeNotebook({ id: "nb-2", modified: 300 }));
    seedNotebook(makeNotebook({ id: "nb-3", modified: 200, deleted: true }));

    const all = await getAllNotebooks();

    expect(all.map((n) => n.id)).toEqual(["nb-2", "nb-1"]);
  });
});

describe("getAllNotebooksForSync", () => {
  it("includes deleted notebooks, sorted by modified desc", async () => {
    seedNotebook(makeNotebook({ id: "nb-1", modified: 100 }));
    seedNotebook(makeNotebook({ id: "nb-2", modified: 300, deleted: true }));

    const all = await getAllNotebooksForSync();

    expect(all.map((n) => n.id)).toEqual(["nb-2", "nb-1"]);
  });
});

describe("deleteNotebook", () => {
  it("soft-deletes the notebook and cascades to its notes", async () => {
    seedNotebook(makeNotebook({ id: "nb-a", version: 1 }));
    seedNote(makeNote({ id: "note-1", notebookId: "nb-a" }));
    seedNote(makeNote({ id: "note-2", notebookId: "nb-a" }));

    await deleteNotebook("nb-a");

    const nb = stores.notebooks.get("nb-a");
    expect(nb.deleted).toBe(true);
    expect(nb.version).toBe(2);
    expect(nb.synced).toBe(false);

    expect(stores.notes.get("note-1").deleted).toBe(true);
    expect(stores.notes.get("note-2").deleted).toBe(true);
  });

  it("does not re-delete notes that are already deleted", async () => {
    seedNotebook(makeNotebook({ id: "nb-a" }));
    seedNote(makeNote({ id: "note-1", notebookId: "nb-a", deleted: true, version: 5 }));

    await deleteNotebook("nb-a");

    // Version should be untouched since the note was already deleted (loop skips it)
    expect(stores.notes.get("note-1").version).toBe(5);
  });

  it("throws when notebook does not exist", async () => {
    await expect(deleteNotebook("ghost")).rejects.toThrow("Notebook not found");
  });
});

describe("purgeNotebook", () => {
  it("purges all notes in the notebook and stubs the notebook", async () => {
    seedNotebook(makeNotebook({ id: "nb-a", title: "Notebook A", lastSyncedEtag: "etag-1" }));
    seedNote(makeNote({ id: "note-1", notebookId: "nb-a" }));

    await purgeNotebook("nb-a");

    // Note should be purged (stubbed)
    expect(stores.notes.get("note-1").purged).toBe(true);
    expect(stores.noteContent.has("note-1")).toBe(false);

    // Notebook should be stubbed
    const nb = stores.notebooks.get("nb-a");
    expect(nb.purged).toBe(true);
    expect(nb.deleted).toBe(true);
    expect(nb.synced).toBe(false);
    expect(nb.title).toBe("Notebook A");
    expect(nb.lastSyncedEtag).toBe("etag-1");
  });

  it("is a no-op when notebook does not exist", async () => {
    await expect(purgeNotebook("ghost")).resolves.toBeUndefined();
  });
});

describe("permanentlyDeleteNotebook", () => {
  it("removes the notebook record entirely", async () => {
    seedNotebook(makeNotebook({ id: "nb-a" }));

    await permanentlyDeleteNotebook("nb-a");

    expect(stores.notebooks.has("nb-a")).toBe(false);
  });
});

// ── createNote ────────────────────────────────────────────────────────────────

describe("createNote", () => {
  it("creates a note with expected defaults and dispatches note-created", async () => {
    const events = [];
    window.addEventListener("note-created", (e) => events.push(e));

    const note = await createNote({ title: "New note", notebookId: "nb-a" });

    expect(note.title).toBe("New note");
    expect(note.notebookId).toBe("nb-a");
    expect(note.version).toBe(1);
    expect(note.synced).toBe(false);
    expect(note.deleted).toBe(false);
    expect(stores.notes.has(note.id)).toBe(true);
    expect(stores.noteContent.has(note.id)).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0].detail.noteId).toBe(note.id);
    window.removeEventListener("note-created", events[0]);
  });

  it("defaults notebookId to null for quick notes", async () => {
    const note = await createNote({ title: "Quick note" });
    expect(note.notebookId).toBeNull();
    expect(stores.notes.get(note.id).notebookId).toBeNull();
  });
});

// ── Note read/list operations ───────────────────────────────────────────────

describe("getAllNotes", () => {
  it("filters deleted notes and sorts by modified desc", async () => {
    seedNote(makeNote({ id: "note-1", modified: 100 }));
    seedNote(makeNote({ id: "note-2", modified: 300 }));
    seedNote(makeNote({ id: "note-3", modified: 200, deleted: true }));

    const all = await getAllNotes();

    expect(all.map((n) => n.id)).toEqual(["note-2", "note-1"]);
  });
});

describe("getAllNotesForSync / getAllNoteMetadataForSync", () => {
  it("includes deleted and non-deleted notes without filtering", async () => {
    seedNote(makeNote({ id: "note-1" }));
    seedNote(makeNote({ id: "note-2", deleted: true }));

    const forSync = await getAllNotesForSync();
    const metaForSync = await getAllNoteMetadataForSync();

    expect(forSync.map((n) => n.id).sort()).toEqual(["note-1", "note-2"]);
    expect(metaForSync.map((n) => n.id).sort()).toEqual(["note-1", "note-2"]);
  });
});

describe("getQuickNotes", () => {
  it("returns only non-deleted notes with null notebookId, sorted by modified desc", async () => {
    seedNote(makeNote({ id: "note-1", notebookId: null, modified: 100 }));
    seedNote(makeNote({ id: "note-2", notebookId: null, modified: 300 }));
    seedNote(makeNote({ id: "note-3", notebookId: "nb-a", modified: 200 }));
    seedNote(makeNote({ id: "note-4", notebookId: null, modified: 400, deleted: true }));

    const quick = await getQuickNotes();

    expect(quick.map((n) => n.id)).toEqual(["note-2", "note-1"]);
  });
});

describe("getNoteIndex", () => {
  it("returns the index record only", async () => {
    seedNote(makeNote({ id: "note-1", title: "Hi" }));

    const idx = await getNoteIndex("note-1");

    expect(idx.id).toBe("note-1");
    expect(idx.title).toBe("Hi");
    // Index record should not carry content-only fields like `content`
    expect(idx.content).toBeUndefined();
  });
});

describe("getNote / getRawNote", () => {
  it("merges index and content into a full note", async () => {
    seedNote(makeNote({ id: "note-1", content: "hello world", title: "T" }));

    const note = await getNote("note-1");

    expect(note.id).toBe("note-1");
    expect(note.title).toBe("T");
    expect(note.content).toBe("hello world");
    expect(note.tasks).toEqual([]);
  });

  it("returns null when the note does not exist", async () => {
    expect(await getNote("ghost")).toBeNull();
    expect(await getRawNote("ghost")).toBeNull();
  });

  it("getRawNote returns content without decrypting, even if flagged encrypted", async () => {
    seedNote(makeNote({ id: "note-1", content: "plaintext-ish" }));
    stores.notes.set("note-1", { ...stores.notes.get("note-1"), encrypted: true });

    const raw = await getRawNote("note-1");

    // getRawNote must not attempt decryption — content passes through untouched
    expect(raw.content).toBe("plaintext-ish");
    expect(raw.tasks).toEqual([]);
  });

  it("decrypts an encrypted note when unlocked", async () => {
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });
    seedNote(makeNote({ id: "note-1", content: "secret" }));
    // Re-save via updateNote to go through the real encryption path
    await updateNote("note-1", { content: "secret payload" });

    const note = await getNote("note-1");

    expect(note.content).toBe("secret payload");
    expect(note.encrypted).toBeUndefined();
  });

  it("throws when reading an encrypted note while app is locked", async () => {
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });
    seedNote(makeNote({ id: "note-1", content: "secret" }));
    await updateNote("note-1", { content: "secret payload" });

    _appUnlocked = false;
    await expect(getNote("note-1")).rejects.toThrow(/locked/);
  });

  it("still reads an encrypted note after local encryption was switched off", async () => {
    // It stays encrypted until localEncryption.js has converted it
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });
    seedNote(makeNote({ content: "secret" }));
    await updateNote("note-1", { content: "secret" });
    stores.settings.delete("encrypt_local_data");
    expect(stores.notes.get("note-1").encrypted).toBe(true);

    expect((await getNote("note-1")).content).toBe("secret");
  });
});

describe("deleteNote", () => {
  it("soft-deletes and bumps version", async () => {
    seedNote(makeNote({ id: "note-1", version: 2 }));

    const result = await deleteNote("note-1");

    expect(result.deleted).toBe(true);
    expect(stores.notes.get("note-1").deleted).toBe(true);
    expect(stores.notes.get("note-1").version).toBe(3);
    expect(stores.notes.get("note-1").synced).toBe(false);
  });

  it("throws when note does not exist", async () => {
    await expect(deleteNote("ghost")).rejects.toThrow("Note not found");
  });
});

describe("permanentlyDeleteNote", () => {
  it("removes both index and content records", async () => {
    seedNote(makeNote({ id: "note-1" }));

    await permanentlyDeleteNote("note-1");

    expect(stores.notes.has("note-1")).toBe(false);
    expect(stores.noteContent.has("note-1")).toBe(false);
  });
});

describe("permanentlyDeleteNotesInNotebook", () => {
  it("removes all notes (index + content) belonging to the notebook", async () => {
    seedNote(makeNote({ id: "note-1", notebookId: "nb-a" }));
    seedNote(makeNote({ id: "note-2", notebookId: "nb-a" }));
    seedNote(makeNote({ id: "note-3", notebookId: "nb-b" }));

    await permanentlyDeleteNotesInNotebook("nb-a");

    expect(stores.notes.has("note-1")).toBe(false);
    expect(stores.notes.has("note-2")).toBe(false);
    expect(stores.noteContent.has("note-1")).toBe(false);
    expect(stores.noteContent.has("note-2")).toBe(false);
    // Untouched
    expect(stores.notes.has("note-3")).toBe(true);
  });
});

// ── Recycle bin ──────────────────────────────────────────────────────────────

describe("getDeletedNotebooks / getDeletedNotes", () => {
  it("returns only deleted-and-not-purged records, sorted by modified desc", async () => {
    seedNotebook(makeNotebook({ id: "nb-1", deleted: true, modified: 100 }));
    seedNotebook(makeNotebook({ id: "nb-2", deleted: true, modified: 300 }));
    seedNotebook(makeNotebook({ id: "nb-3", deleted: true, purged: true, modified: 200 }));
    seedNotebook(makeNotebook({ id: "nb-4", deleted: false, modified: 400 }));

    const deletedNotebooks = await getDeletedNotebooks();
    expect(deletedNotebooks.map((n) => n.id)).toEqual(["nb-2", "nb-1"]);

    seedNote(makeNote({ id: "note-1", deleted: true, modified: 100 }));
    seedNote(makeNote({ id: "note-2", deleted: true, modified: 300 }));
    seedNote(makeNote({ id: "note-3", deleted: true, purged: true, modified: 200 }));
    seedNote(makeNote({ id: "note-4", deleted: false, modified: 400 }));

    const deletedNotes = await getDeletedNotes();
    expect(deletedNotes.map((n) => n.id)).toEqual(["note-2", "note-1"]);
  });
});

describe("restoreNotebook", () => {
  it("clears deleted and bumps version", async () => {
    seedNotebook(makeNotebook({ id: "nb-1", deleted: true, version: 1 }));

    const restored = await restoreNotebook("nb-1");

    expect(restored.deleted).toBe(false);
    expect(restored.version).toBe(2);
    expect(restored.synced).toBe(false);
  });

  it("throws when notebook does not exist", async () => {
    await expect(restoreNotebook("ghost")).rejects.toThrow("Notebook not found");
  });
});

describe("restoreNote", () => {
  it("clears deleted and bumps version", async () => {
    seedNote(makeNote({ id: "note-1", deleted: true, version: 1 }));

    const restored = await restoreNote("note-1");

    expect(restored.deleted).toBe(false);
    expect(restored.version).toBe(2);
    expect(restored.synced).toBe(false);
  });

  it("throws when note does not exist", async () => {
    await expect(restoreNote("ghost")).rejects.toThrow("Note not found");
  });
});

// ── File/blob operations ─────────────────────────────────────────────────────
// Note: the top-of-file `vi.mock("./storage.js", ...)` factory replaces the
// exported getFile/saveFile with fakes backed by `fileStore` (a plain Map) for
// ALL consumers of this module, including this test file's own imports. So the
// imported `saveFile`/`getFile` here exercise the mock, not the real
// db-backed implementation — assert against `fileStore`, not `stores.files`.

describe("saveFile / getFile", () => {
  it("stores a Blob and returns a generated id", async () => {
    const blob = new Blob(["hello"], { type: "text/plain" });

    const id = await saveFile(blob);

    expect(typeof id).toBe("string");
    expect(fileStore.has(id)).toBe(true);
  });

  it("round-trips a Blob through getFile", async () => {
    const blob = new Blob(["hello world"], { type: "text/plain" });
    const id = await saveFile(blob);

    const retrieved = await getFile(id);

    expect(retrieved).toBe(blob);
  });

  it("getFile returns null for a missing id", async () => {
    expect(await getFile("missing")).toBeNull();
  });

  // The mock at the top of this file replaces saveFile/getFile for every
  // importer, so these two reach past it via the real module to exercise the
  // db-backed implementation and assert against `stores.files`.
  it("persists the Blob itself rather than unwrapping it to an ArrayBuffer", async () => {
    const real = await vi.importActual("./storage.js");
    await real.initStorage();
    const blob = new Blob(["payload"], { type: "application/pdf" });

    const id = await real.saveFile(blob);

    // IndexedDB stores Blobs natively, so the old blob.arrayBuffer() hop bought
    // nothing and cost a full extra copy of the payload in JS heap — on a
    // 1000-page PDF that is tens of MB per file, which OOM-killed the WebView
    // renderer mid-sync on low-end Android. A stored ArrayBuffer here means the
    // implementation unwrapped (and therefore duplicated) the payload again.
    // Branded by toString tag, not instanceof: vi.importActual gives the module
    // a different realm, so its Blob/ArrayBuffer constructors are not the ones
    // in scope here and instanceof would be false for a perfectly good Blob.
    const stored = stores.files.get(id);
    expect(Object.prototype.toString.call(stored.data)).toBe("[object Blob]");
    expect(stored.type).toBe("application/pdf");
    expect(await stored.data.text()).toBe("payload");
  });

  it("still reads back ArrayBuffer records written by older versions", async () => {
    // Backward compatibility: files saved before the Blob change are stored as
    // ArrayBuffers and must keep loading.
    const real = await vi.importActual("./storage.js");
    await real.initStorage();
    // Seed after initStorage: the shared `stores` maps are reset per test.
    const bytes = new TextEncoder().encode("legacy").buffer;
    stores.files.set("legacy-1", { id: "legacy-1", data: bytes, type: "application/pdf" });

    const retrieved = await real.getFile("legacy-1");

    expect(retrieved).toBeInstanceOf(Blob);
    expect(retrieved.type).toBe("application/pdf");
    expect(await retrieved.text()).toBe("legacy");
  });
});

describe("checkFileExists / deleteFile", () => {
  it("returns true for a file that exists in the store", async () => {
    seedFile("file-1");

    expect(await checkFileExists("file-1")).toBe(true);
  });

  it("returns false for a file that does not exist", async () => {
    expect(await checkFileExists("missing-file")).toBe(false);
  });

  it("deleteFile removes the record from the files store", async () => {
    seedFile("file-1");

    await deleteFile("file-1");

    expect(stores.files.has("file-1")).toBe(false);
  });
});

// ── Settings ─────────────────────────────────────────────────────────────────

describe("getSetting / setSetting", () => {
  it("returns null for an unset key", async () => {
    expect(await getSetting("nonexistent")).toBeNull();
  });

  it("round-trips a value", async () => {
    await setSetting("myKey", { nested: true });
    expect(await getSetting("myKey")).toEqual({ nested: true });
  });
});

describe("getStorageVersion / setStorageVersion", () => {
  it("defaults to 1 when unset", async () => {
    expect(await getStorageVersion()).toBe(1);
  });

  it("round-trips a version number", async () => {
    await setStorageVersion(3);
    expect(await getStorageVersion()).toBe(3);
  });
});

describe("isLocalEncryptionEnabled", () => {
  it("defaults to false when unset", async () => {
    expect(await isLocalEncryptionEnabled()).toBe(false);
  });

  it("reflects the stored setting", async () => {
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });
    expect(await isLocalEncryptionEnabled()).toBe(true);
  });
});

// ── saveNote (sync path) ─────────────────────────────────────────────────────

describe("saveNote", () => {
  it("splits and stores a full note, dispatching datachange", async () => {
    const events = [];
    window.addEventListener("datachange", (e) => events.push(e));

    await saveNote(makeNote({ id: "note-sync", content: "from sync" }));

    expect(stores.notes.has("note-sync")).toBe(true);
    expect(stores.noteContent.get("note-sync").content).toBe("from sync");
    expect(events).toHaveLength(1);
    expect(events[0].detail.noteId).toBe("note-sync");
    window.removeEventListener("datachange", events[0]);
  });

  it("skipEncryption stores content as-is without encrypting", async () => {
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });

    await saveNote(makeNote({ id: "note-sync", content: "plain from sync" }), {
      skipEncryption: true,
    });

    expect(stores.noteContent.get("note-sync").content).toBe("plain from sync");
    // Encrypted flag on the index should remain whatever was on the note object
    // (splitNote copies note.encrypted verbatim since skipEncryption never sets index.encrypted)
    expect(stores.notes.get("note-sync").encrypted).toBeUndefined();
  });
});

// ── getStorageStats ──────────────────────────────────────────────────────────

describe("getStorageStats", () => {
  it("counts notebooks, notes, and quick notes", async () => {
    seedNotebook(makeNotebook({ id: "nb-1" }));
    seedNote(makeNote({ id: "note-1", notebookId: "nb-1" }));
    seedNote(makeNote({ id: "note-2", notebookId: null }));
    seedNote(makeNote({ id: "note-3", notebookId: null, deleted: true }));

    const stats = await getStorageStats();

    expect(stats.notebookCount).toBe(1);
    expect(stats.noteCount).toBe(2); // deleted note-3 excluded
    expect(stats.quickNoteCount).toBe(1); // note-2 only (note-3 filtered out earlier)
  });

  it("does not count notebooks shared with the user, or the notes in them", async () => {
    seedNotebook(makeNotebook({ id: "nb-own" }));
    seedNotebook(makeNotebook({ id: "nb-shared", origin: "shared" }));
    seedNote(makeNote({ id: "note-own", notebookId: "nb-own" }));
    seedNote(makeNote({ id: "note-shared", notebookId: "nb-shared" }));
    seedNote(makeNote({ id: "note-quick", notebookId: null }));

    expect(await getStorageStats()).toEqual({
      notebookCount: 1,
      noteCount: 2,
      quickNoteCount: 1,
    });
  });
});

// ── fixCorruptedNotes ─────────────────────────────────────────────────────────

describe("fixCorruptedNotes", () => {
  it("sets encrypted:true on the index when content looks encrypted but flag is missing", async () => {
    seedNote(makeNote({ id: "note-1" }));
    stores.noteContent.set("note-1", {
      ...stores.noteContent.get("note-1"),
      content: { data: "cipher", iv: "iv" },
    });
    stores.notes.set("note-1", { ...stores.notes.get("note-1"), encrypted: false });

    const result = await fixCorruptedNotes();

    expect(result.fixed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(stores.notes.get("note-1").encrypted).toBe(true);
  });

  it("detects encrypted strokes blobs too", async () => {
    seedNote(makeNote({ id: "note-1" }));
    stores.noteContent.set("note-1", {
      ...stores.noteContent.get("note-1"),
      strokes: { data: "cipher", iv: "iv" },
    });
    stores.notes.set("note-1", { ...stores.notes.get("note-1"), encrypted: false });

    const result = await fixCorruptedNotes();

    expect(result.fixed).toBe(1);
    expect(stores.notes.get("note-1").encrypted).toBe(true);
  });

  it("skips notes that are already correctly flagged or not encrypted", async () => {
    seedNote(makeNote({ id: "note-1", content: "plain text" }));

    const result = await fixCorruptedNotes();

    expect(result.fixed).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it("skips content records with no matching index entry", async () => {
    stores.noteContent.set("orphan-1", { id: "orphan-1", content: "orphaned" });

    const result = await fixCorruptedNotes();

    expect(result.fixed).toBe(0);
    expect(result.skipped).toBe(0);
  });
});

// ── initStorage / _migrateThumbnailsToNoteContent ────────────────────────────

describe("initStorage thumbnail migration", () => {
  it("removes stale thumbnailFileId/thumbnailTimestamp and deletes the orphaned blob", async () => {
    // Reset the "done" flag so migration runs again, and seed a note with legacy fields.
    stores.settings.delete("thumbnailMigrationV5Done");
    seedFile("thumb-1");
    seedNote(makeNote({ id: "note-1" }));
    stores.notes.set("note-1", {
      ...stores.notes.get("note-1"),
      thumbnailFileId: "thumb-1",
      thumbnailTimestamp: 12345,
    });

    await initStorage();

    const idx = stores.notes.get("note-1");
    expect(idx.thumbnailFileId).toBeUndefined();
    expect(idx.thumbnailTimestamp).toBeUndefined();
    expect(stores.files.has("thumb-1")).toBe(false);
    expect(await getSetting("thumbnailMigrationV5Done")).toBe(true);
  });

  it("is a no-op (does not re-scan) once the migration flag is already set", async () => {
    stores.settings.set("thumbnailMigrationV5Done", {
      key: "thumbnailMigrationV5Done",
      value: true,
    });
    seedFile("thumb-1");
    seedNote(makeNote({ id: "note-1" }));
    stores.notes.set("note-1", {
      ...stores.notes.get("note-1"),
      thumbnailFileId: "thumb-1",
    });

    await initStorage();

    // Migration flag already true — should skip the scan, leaving legacy fields intact
    const idx = stores.notes.get("note-1");
    expect(idx.thumbnailFileId).toBe("thumb-1");
    expect(stores.files.has("thumb-1")).toBe(true);
  });

  it("does nothing when no notes have a thumbnailFileId", async () => {
    stores.settings.delete("thumbnailMigrationV5Done");
    seedNote(makeNote({ id: "note-1" }));

    await expect(initStorage()).resolves.toBeDefined();
    expect(await getSetting("thumbnailMigrationV5Done")).toBe(true);
  });
});

// ── splitNote/mergeNote via createNote — derived flags ───────────────────────

describe("splitNote derived flags (via createNote + updateNote)", () => {
  it("sets hasStrokes/hasContent/hasRecognition based on note content", async () => {
    const note = await createNote({ title: "T" });
    await updateNote(note.id, {
      strokes: [{ id: "s1", x: [1], y: [1], pressure: [1], width: 2 }],
      content: "some text",
      recognition: { fullText: "recognized text" },
    });

    const idx = stores.notes.get(note.id);
    expect(idx.hasStrokes).toBe(true);
    expect(idx.hasContent).toBe(true);
    expect(idx.hasRecognition).toBe(true);
  });

  it("flags are false for empty strokes/content/recognition", async () => {
    const note = await createNote({ title: "T" });
    await updateNote(note.id, { strokes: [], content: "   ", recognition: null });

    const idx = stores.notes.get(note.id);
    expect(idx.hasStrokes).toBe(false);
    expect(idx.hasContent).toBe(false); // whitespace-only content trims to empty
    expect(idx.hasRecognition).toBe(false);
  });

  it("hasRecognition is false when fullText is an empty string", async () => {
    const note = await createNote({ title: "T" });
    await updateNote(note.id, { recognition: { fullText: "" } });

    expect(stores.notes.get(note.id).hasRecognition).toBe(false);
  });

  it("stores a metadata-only media snapshot in the index (no fileId/positions)", async () => {
    const note = await createNote({ title: "T" });
    await updateNote(note.id, {
      media: [
        { id: "m1", name: "img.png", type: "image", size: 100, fileId: "file-x", x: 5, y: 5 },
      ],
    });

    const idx = stores.notes.get(note.id);
    expect(idx.media[0]).toEqual({
      id: "m1",
      name: "img.png",
      type: "image",
      size: 100,
      deleted: undefined,
    });
    expect(idx.media[0].fileId).toBeUndefined();
    expect(idx.media[0].x).toBeUndefined();

    // Content store retains the full object
    const content = stores.noteContent.get(note.id);
    expect(content.media[0].fileId).toBe("file-x");
    expect(content.media[0].x).toBe(5);
  });

  it("stores a metadata-only recordings snapshot in the index (no fileId)", async () => {
    const note = await createNote({ title: "T" });
    await updateNote(note.id, {
      recordings: [{ id: "r1", name: "clip.wav", duration: 30, fileId: "file-r" }],
    });

    const idx = stores.notes.get(note.id);
    expect(idx.recordings[0]).toEqual({
      id: "r1",
      name: "clip.wav",
      duration: 30,
      deleted: undefined,
    });
    expect(idx.recordings[0].fileId).toBeUndefined();

    const content = stores.noteContent.get(note.id);
    expect(content.recordings[0].fileId).toBe("file-r");
  });
});

// ── Merge baselines (noteBase) ─────────────────────────────────────────────────
// The text both sides last agreed on; the common ancestor of the three-way merge.

describe("noteBase", () => {
  it("stores and returns the baseline text", async () => {
    seedNote(makeNote());
    await setNoteBase("note-1", "<p>synced</p>");

    expect(await getNoteBase("note-1")).toBe("<p>synced</p>");
    expect(stores.noteBase.get("note-1").encrypted).toBe(false);
  });

  it("keeps an empty string as a real baseline", async () => {
    seedNote(makeNote());
    await setNoteBase("note-1", "");
    expect(await getNoteBase("note-1")).toBe("");
  });

  it("returns null when there is none, and ignores non-string content", async () => {
    expect(await getNoteBase("nope")).toBeNull();
    await setNoteBase("note-1", { not: "a string" });
    expect(stores.noteBase.has("note-1")).toBe(false);
  });

  it("is never written by local edits, saves or etag updates", async () => {
    seedNote(makeNote({ synced: false, modified: 5 }));
    await updateNote("note-1", { content: "<p>typed</p>" });
    await saveNote({ ...makeNote(), content: "<p>saved</p>" });
    await updateNoteEtag("note-1", "etag-new");

    expect(stores.noteBase.size).toBe(0);
  });

  it("is encrypted at rest when local encryption is on and the app is unlocked", async () => {
    seedNote(makeNote());
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });

    await setNoteBase("note-1", "<p>secret</p>");

    const row = stores.noteBase.get("note-1");
    expect(row.encrypted).toBe(true);
    // Stored as an encrypted {data, iv} blob, never as the plain string
    expect(typeof row.content).toBe("object");
    expect(row.content.iv).toBe("iv");
    expect(await getNoteBase("note-1")).toBe("<p>secret</p>");
  });

  it("drops the baseline instead of storing plaintext when encryption is on but the app is locked", async () => {
    seedNote(makeNote());
    await setNoteBase("note-1", "<p>old</p>");
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });
    _appUnlocked = false;

    await setNoteBase("note-1", "<p>new</p>");

    expect(stores.noteBase.has("note-1")).toBe(false);
  });

  it("reads as absent while an encrypted baseline cannot be decrypted (app locked)", async () => {
    seedNote(makeNote());
    stores.settings.set("encrypt_local_data", { key: "encrypt_local_data", value: true });
    await setNoteBase("note-1", "<p>secret</p>");
    _appUnlocked = false;

    expect(await getNoteBase("note-1")).toBeNull();
  });

  it("survives moving the note to the trash and restoring it", async () => {
    seedNote(makeNote());
    await setNoteBase("note-1", "<p>keep</p>");

    await deleteNote("note-1");
    expect(await getNoteBase("note-1")).toBe("<p>keep</p>");
    await restoreNote("note-1");
    expect(await getNoteBase("note-1")).toBe("<p>keep</p>");
  });

  it("is removed when the note is purged", async () => {
    seedNote(makeNote());
    await setNoteBase("note-1", "<p>x</p>");
    await purgeNote("note-1");
    expect(stores.noteBase.has("note-1")).toBe(false);
  });

  it("is removed for every note when a notebook is purged", async () => {
    seedNote(makeNote({ id: "n1", notebookId: "nb-a" }));
    seedNote(makeNote({ id: "n2", notebookId: "nb-a" }));
    seedNotebook(makeNotebook({ id: "nb-a" }));
    await setNoteBase("n1", "a");
    await setNoteBase("n2", "b");

    await purgeNotebook("nb-a");

    expect(stores.noteBase.size).toBe(0);
  });

  it("is removed by permanentlyDeleteNote and permanentlyDeleteNotesInNotebook", async () => {
    seedNote(makeNote({ id: "n1", notebookId: "nb-a" }));
    seedNote(makeNote({ id: "n2", notebookId: "nb-a" }));
    seedNote(makeNote({ id: "n3", notebookId: "nb-b" }));
    for (const id of ["n1", "n2", "n3"]) await setNoteBase(id, id);

    await permanentlyDeleteNote("n1");
    expect([...stores.noteBase.keys()].sort()).toEqual(["n2", "n3"]);

    await permanentlyDeleteNotesInNotebook("nb-a");
    expect([...stores.noteBase.keys()]).toEqual(["n3"]);
  });

  it("is removed by clearAllData and purgeLocalData", async () => {
    seedNote(makeNote());
    await setNoteBase("note-1", "x");
    await purgeLocalData();
    expect(stores.noteBase.size).toBe(0);

    await setNoteBase("note-1", "x");
    await clearAllData();
    expect(stores.noteBase.size).toBe(0);
  });

  it("deleteNoteBase removes a single baseline", async () => {
    await setNoteBase("a", "1");
    await setNoteBase("b", "2");
    await deleteNoteBase("a");
    expect([...stores.noteBase.keys()]).toEqual(["b"]);
  });

  it("sweeps orphaned and purged-stub baselines on init, keeping live ones", async () => {
    seedNote(makeNote({ id: "live" }));
    seedNote(makeNote({ id: "stub", purged: true }));
    await setNoteBase("live", "keep");
    await setNoteBase("stub", "drop");
    await setNoteBase("gone", "drop");

    await initStorage();

    expect([...stores.noteBase.keys()]).toEqual(["live"]);
  });
});

// ── Notebooks shared with the user ─────────────────────────────────────────────
// A recipient may edit content where the share grants it and do nothing else:
// delete, purge, move, copy and restore are the owner's, whatever is granted.

describe("notebooks shared with this user", () => {
  const sharedNotebook = (sharePermissions, extra = {}) =>
    makeNotebook({ id: "nb-shared", origin: "shared", sharePermissions, ...extra });

  function seedShared(sharePermissions, extra) {
    seedNotebook(sharedNotebook(sharePermissions, extra));
    seedNotebook(makeNotebook({ id: "nb-own" }));
    seedNote(makeNote({ id: "n-shared", notebookId: "nb-shared", title: "Theirs" }));
    seedNote(makeNote({ id: "n-own", notebookId: "nb-own", title: "Mine" }));
    seedNote(makeNote({ id: "n-quick", notebookId: null, title: "Quick" }));
  }

  const snapshotOf = () => ({
    notebooks: structuredClone([...stores.notebooks.entries()]),
    notes: structuredClone([...stores.notes.entries()]),
    content: structuredClone([...stores.noteContent.entries()]),
  });

  // Switched off in Settings, notebooks shared earlier stay on the device (they
  // are not synced) but are not shown
  describe("with sharing switched off", () => {
    beforeEach(() => seedShared(7));

    afterEach(() => localStorage.removeItem("sharing_enabled"));

    it("shows the user's own notebooks and notes only", async () => {
      localStorage.setItem("sharing_enabled", "false");
      expect((await getAllNotebooks()).map((n) => n.id)).toEqual(["nb-own"]);
      expect((await getAllNotes()).map((n) => n.id).sort()).toEqual(["n-own", "n-quick"]);
      expect(await getNotesByNotebook("nb-shared")).toEqual([]);
      expect((await getNotesByNotebook("nb-own")).map((n) => n.id)).toEqual(["n-own"]);
    });

    it("keeps them for the sync, which leaves them alone itself", async () => {
      localStorage.setItem("sharing_enabled", "false");
      expect((await getAllNotebooksForSync()).map((n) => n.id).sort()).toEqual([
        "nb-own",
        "nb-shared",
      ]);
      expect((await getAllNotesForSync()).map((n) => n.id)).toContain("n-shared");
    });

    it("shows them again when sharing is switched on", async () => {
      localStorage.setItem("sharing_enabled", "true");
      expect((await getAllNotebooks()).map((n) => n.id).sort()).toEqual(["nb-own", "nb-shared"]);
      expect((await getAllNotes()).map((n) => n.id)).toContain("n-shared");
      expect((await getNotesByNotebook("nb-shared")).map((n) => n.id)).toEqual(["n-shared"]);
    });
  });

  // Whatever the share grants, none of these may ever succeed
  describe.each([
    ["read-only", 1],
    ["collab", 7],
    ["everything granted", 31],
  ])("a %s share", (_label, permissions) => {
    beforeEach(() => seedShared(permissions));

    it.each([
      ["deleteNote", () => deleteNote("n-shared")],
      ["deleteNotebook", () => deleteNotebook("nb-shared")],
      ["purgeNote", () => purgeNote("n-shared")],
      ["purgeNotebook", () => purgeNotebook("nb-shared")],
      ["restoreNote", () => restoreNote("n-shared")],
      ["restoreNotebook", () => restoreNotebook("nb-shared")],
      ["moveNote out of it", () => moveNote("n-shared", "nb-own")],
      ["moveNote out of it to quick notes", () => moveNote("n-shared", null)],
      ["moveNote into it", () => moveNote("n-own", "nb-shared")],
      ["moveNote a quick note into it", () => moveNote("n-quick", "nb-shared")],
      ["copyNote out of it", () => copyNote("n-shared", "nb-own")],
      ["copyNote into it", () => copyNote("n-own", "nb-shared")],
    ])("refuses %s and leaves the data untouched", async (_name, action) => {
      const before = snapshotOf();

      await expect(action()).rejects.toBeInstanceOf(ShareRestrictedError);

      expect(snapshotOf()).toEqual(before);
    });

    it("still lets the sync layer store and drop the owner's changes", async () => {
      await saveNote({
        ...makeNote({ id: "n-shared", notebookId: "nb-shared" }),
        title: "Edited by owner",
      });
      expect(stores.notes.get("n-shared").title).toBe("Edited by owner");

      await permanentlyDeleteNote("n-shared");
      expect(stores.notes.has("n-shared")).toBe(false);

      await permanentlyDeleteNotesInNotebook("nb-shared");
      await permanentlyDeleteNotebook("nb-shared");
      expect(stores.notebooks.has("nb-shared")).toBe(false);
    });

    it("does not stand in the way of the user's own notes", async () => {
      await expect(deleteNote("n-own")).resolves.toBeDefined();
      await expect(moveNote("n-quick", "nb-own")).resolves.not.toThrow();
    });
  });

  describe("content writes", () => {
    it("are allowed for a collaborator: edit, create, rename", async () => {
      seedShared(7);
      await expect(updateNote("n-shared", { title: "Edited" })).resolves.toMatchObject({
        title: "Edited",
      });
      await expect(createNote({ title: "New", notebookId: "nb-shared" })).resolves.toMatchObject({
        notebookId: "nb-shared",
      });
      await expect(updateNotebook("nb-shared", { title: "Renamed" })).resolves.toMatchObject({
        title: "Renamed",
      });
    });

    it.each([
      ["read-only", 1],
      ["update without create", 3],
    ])("are refused on a %s share", async (_label, permissions) => {
      seedShared(permissions);
      const before = snapshotOf();

      await expect(updateNote("n-shared", { title: "x" })).rejects.toBeInstanceOf(
        ShareRestrictedError,
      );
      await expect(createNote({ title: "x", notebookId: "nb-shared" })).rejects.toBeInstanceOf(
        ShareRestrictedError,
      );
      await expect(updateNotebook("nb-shared", { title: "x" })).rejects.toBeInstanceOf(
        ShareRestrictedError,
      );

      expect(snapshotOf()).toEqual(before);
    });

    it("are refused once the share ended, even if it granted editing", async () => {
      seedShared(7, { shareEnded: true });
      await expect(updateNote("n-shared", { title: "x" })).rejects.toBeInstanceOf(
        ShareRestrictedError,
      );
    });

    it("never concern the user's own notebooks or quick notes", async () => {
      seedShared(1);
      await expect(updateNote("n-own", { title: "x" })).resolves.toBeDefined();
      await expect(updateNote("n-quick", { title: "x" })).resolves.toBeDefined();
      await expect(createNote({ title: "x", notebookId: "nb-own" })).resolves.toBeDefined();
      await expect(createNote({ title: "x" })).resolves.toBeDefined();
    });
  });
});

describe("the recycle bin and notebooks shared with the user", () => {
  it("never lists what the owner deleted: that is the owner's to restore", async () => {
    seedNotebook(makeNotebook({ id: "nb-own", deleted: true }));
    seedNotebook(makeNotebook({ id: "nb-shared", origin: "shared", deleted: true }));
    seedNotebook(makeNotebook({ id: "nb-live", origin: "shared" }));
    seedNote(makeNote({ id: "n-own", notebookId: "nb-own", deleted: true }));
    seedNote(makeNote({ id: "n-shared", notebookId: "nb-live", deleted: true }));
    seedNote(makeNote({ id: "n-quick", notebookId: null, deleted: true }));

    expect((await getDeletedNotebooks()).map((n) => n.id)).toEqual(["nb-own"]);
    expect((await getDeletedNotes()).map((n) => n.id).sort()).toEqual(["n-own", "n-quick"]);
  });
});

describe("discardLocalChanges", () => {
  it("turns an unsynced note into a clean, out-of-date one so the next sync takes the server's version", async () => {
    seedNote(makeNote({ id: "n1", synced: false, lastSyncedEtag: "e1", restoredAt: 5 }));

    await discardLocalChanges("n1");

    expect(stores.notes.get("n1")).toMatchObject({ synced: true, lastSyncedEtag: null });
    expect(stores.notes.get("n1")).not.toHaveProperty("restoredAt");
  });

  it("leaves the content untouched and ignores an unknown note", async () => {
    seedNote(makeNote({ id: "n1", content: "mine", synced: false }));
    const content = structuredClone(stores.noteContent.get("n1"));

    await discardLocalChanges("n1");
    await expect(discardLocalChanges("ghost")).resolves.toBeUndefined();

    expect(stores.noteContent.get("n1")).toEqual(content);
  });
});
