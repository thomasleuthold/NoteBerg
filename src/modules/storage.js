/**
 * Storage Module
 * IndexedDB wrapper for notes, notebooks, and settings.
 *
 * Schema v4 — split note storage:
 *   "notes"       — lightweight index (unencrypted, read constantly)
 *   "noteContent" — heavy payload   (encrypted when local encryption is on)
 *   "notebooks"   — unchanged
 *   "files"       — binary blobs    (encrypted when local encryption is on)
 *   "settings"    — key/value (unchanged)
 *   "noteBase"    — v6: last synced text per note, the base of the three-way merge
 *                   (local-only, never uploaded or backed up; see getNoteBase)
 *
 * "notes" index fields (always unencrypted):
 *   id, notebookId, title, created, modified, version,
 *   synced, lastSyncedEtag, deleted, purged, previousNotebookId,
 *   encrypted, background, formatVersion, tags,
 *   hasStrokes, hasContent,
 *   media       — array of { id, name, type, size, deleted } (no blobs, no positions)
 *   recordings  — array of { id, name, duration, deleted } (no fileId)
 *
 * "noteContent" payload fields (content fields encrypted when note.encrypted):
 *   id, content, strokes, deletedStrokes,
 *   media  — full objects incl. fileId, x, y, width, height, rotation, …
 *   deletedMedia, tasks, recognition, penPresets, pdfSource,
 *   recordings       — full objects incl. fileId, duration, name, created, deleted
 *   deletedRecordings — array of fileIds to purge from "files" store
 */

import { openDB } from "idb";
import { mergeNote, splitNote } from "./noteRecord.js";
import { versionedUpdates } from "./noteVersions.js";
import { isSharingEnabled } from "./sharing/enabled.js";
import { isShared } from "./sharing/sharePermissions.js";
import { assertEditable, assertManageable } from "./sharing/shareRestrictions.js";
import { reportWrite } from "./storage_health/storageHealth.js";
import { observeWrites } from "./storage_health/writeObserver.js";
import { decryptBlob, encryptBlob } from "./sync_providers/crypto/syncCrypto.js";
import { blobBytes } from "./sync_providers/utils.js";

export const DB_NAME = "NoteBerg";
export const DB_VERSION = 6;

let db = null;

// ─── Init ─────────────────────────────────────────────────────────────────────

/** openDB on this app's database, wrapped so writes report their outcome (storage_health). */
async function openDBObserved(callbacks) {
  return observeWrites(await openDB(DB_NAME, DB_VERSION, callbacks), reportWrite);
}

export async function initStorage() {
  // Every write through this handle reports whether it reached storage, so a
  // full disk surfaces as a warning instead of a note that only looks saved.
  db = await openDBObserved({
    upgrade(database, oldVersion) {
      // v4: drop old notes store (monolithic) and create split stores.
      // Any existing local data is intentionally discarded — the app
      // will repopulate from Nextcloud on the next sync.
      if (oldVersion < 4) {
        if (database.objectStoreNames.contains("notes")) {
          database.deleteObjectStore("notes");
        }
        if (database.objectStoreNames.contains("noteContent")) {
          database.deleteObjectStore("noteContent");
        }
        if (database.objectStoreNames.contains("syncQueue")) {
          database.deleteObjectStore("syncQueue");
        }
      }

      // notes index store
      if (!database.objectStoreNames.contains("notes")) {
        const noteStore = database.createObjectStore("notes", { keyPath: "id" });
        noteStore.createIndex("notebookId", "notebookId");
        noteStore.createIndex("modified", "modified");
        noteStore.createIndex("created", "created");
      }

      // noteContent payload store
      if (!database.objectStoreNames.contains("noteContent")) {
        database.createObjectStore("noteContent", { keyPath: "id" });
      }

      // notebooks — unchanged
      if (!database.objectStoreNames.contains("notebooks")) {
        const notebookStore = database.createObjectStore("notebooks", { keyPath: "id" });
        notebookStore.createIndex("created", "created");
        notebookStore.createIndex("modified", "modified");
      }

      // files — unchanged
      if (!database.objectStoreNames.contains("files")) {
        database.createObjectStore("files", { keyPath: "id" });
      }

      // settings — unchanged
      if (!database.objectStoreNames.contains("settings")) {
        database.createObjectStore("settings", { keyPath: "key" });
      }

      // v5: recognition job queue. Purely local bookkeeping — never synced, and
      // never written onto a note: a partially recognized note must not look
      // recognized, or hasRecognition would hide it from every retry path.
      if (!database.objectStoreNames.contains("recognitionJobs")) {
        const jobStore = database.createObjectStore("recognitionJobs", { keyPath: "id" });
        jobStore.createIndex("noteId", "noteId");
        jobStore.createIndex("state", "state");
      }

      // v6: merge baselines. Additive — an empty store, nothing to migrate.
      if (!database.objectStoreNames.contains("noteBase")) {
        database.createObjectStore("noteBase", { keyPath: "id" });
      }
    },
  });

  await _migrateThumbnailsToNoteContent();
  await _sweepOrphanedNoteBases();
  console.log(`Storage initialized (v${DB_VERSION})`);
  return db;
}

/**
 * One-time migration: remove stale thumbnailFileId/thumbnailTimestamp from the notes index
 * and delete the corresponding orphaned blobs from the files store.
 * Thumbnails are no longer stored or synced — they are rendered on demand in the
 * overview (see renderNoteSnapshot), so these legacy fields and blobs are dead weight.
 */
async function _migrateThumbnailsToNoteContent() {
  const migrated = await getSetting("thumbnailMigrationV5Done");
  if (migrated) return;

  const allIndexes = await db.getAll("notes");
  let count = 0;

  for (const index of allIndexes) {
    if (!index.thumbnailFileId) continue;
    const fileId = index.thumbnailFileId;
    delete index.thumbnailFileId;
    delete index.thumbnailTimestamp;
    await db.put("notes", index);
    try {
      await db.delete("files", fileId);
    } catch (_) {}
    count++;
  }

  await setSetting("thumbnailMigrationV5Done", true);
  if (count > 0) {
    console.log(`[Storage] Migrated ${count} notes: removed stale thumbnailFileId fields`);
  }
}

// ─── Shared-notebook guards ───────────────────────────────────────────────────
// Notebooks shared with this user are the owner's: a recipient may edit content
// where the share grants it, and nothing more (DESIGN §4). The UI hides what is
// not allowed; these refuse it for any caller that slips past. The sync layer
// (saveNote, saveNotebook, permanentlyDelete*) is deliberately not guarded: it is
// how the owner's changes and a forgotten share reach this device.

/**
 * The notebook record a note belongs to, or null for quick notes. The share
 * guards themselves (assertEditable / assertManageable) live in
 * sharing/shareRestrictions.js for both builds; only this lookup differs from
 * storage.webdav.js (`sharedRecord`: the registry instead of IndexedDB).
 */
async function notebookOfNote(note) {
  return note?.notebookId ? ((await db.get("notebooks", note.notebookId)) ?? null) : null;
}

// ─── ID generation ────────────────────────────────────────────────────────────

export function generateId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch (_e) {
      /* fall through */
    }
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    return ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) =>
      (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16),
    );
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

// ─── Notebook Operations ──────────────────────────────────────────────────────

export async function createNotebook({ title, description = "", color = "#3b82f6" }) {
  const notebook = {
    id: generateId(),
    title,
    description,
    color,
    created: Date.now(),
    modified: Date.now(),
    version: 1,
    synced: false,
    lastSyncedEtag: null,
    deleted: false,
  };

  await db.put("notebooks", await _sealNotebook(notebook));
  console.log("Notebook created:", notebook.id);
  if (typeof window !== "undefined")
    window.dispatchEvent(
      new CustomEvent("notebook-created", { detail: { notebookId: notebook.id } }),
    );
  return notebook;
}

/**
 * Notebooks shared with the user stay on the device when sharing is switched
 * off (they are not synced), but are not shown: the lists below leave them out
 * until sharing is switched on again.
 */
async function _hiddenNotebookIds() {
  if (isSharingEnabled()) return new Set();
  return new Set((await db.getAll("notebooks")).filter(isShared).map((nb) => nb.id));
}

export async function getAllNotebooks() {
  const hidden = await _hiddenNotebookIds();
  const notebooks = await db.getAll("notebooks");
  return _openNotebooks(
    notebooks
      .filter((n) => !n.deleted && !hidden.has(n.id))
      .sort((a, b) => b.modified - a.modified),
  );
}

export async function getAllNotebooksForSync() {
  const notebooks = await db.getAll("notebooks");
  return _openNotebooks(notebooks.sort((a, b) => b.modified - a.modified));
}

export async function getNotebook(id) {
  return _openNotebook(await db.get("notebooks", id));
}

export async function updateNotebook(id, updates) {
  const notebook = await db.get("notebooks", id);
  if (!notebook) throw new Error("Notebook not found");
  assertEditable(notebook, "updateNotebook");

  const updated = {
    ...notebook,
    ...updates,
    modified: Date.now(),
    version: (notebook.version || 0) + 1,
    synced: false,
  };

  await db.put("notebooks", await _sealNotebook(updated));
  console.log("Notebook updated:", id);
  if (typeof window !== "undefined")
    window.dispatchEvent(
      new CustomEvent("datachange", { detail: { notebookId: id, source: "local" } }),
    );
  return _openNotebook(updated);
}

export async function deleteNotebook(id) {
  const notebook = await db.get("notebooks", id);
  if (!notebook) throw new Error("Notebook not found");
  assertManageable(notebook, "deleteNotebook");

  notebook.deleted = true;
  notebook.modified = Date.now();
  notebook.version = (notebook.version || 0) + 1;
  notebook.synced = false;
  await db.put("notebooks", notebook);

  // Soft-delete all notes in this notebook
  const notes = await db.getAllFromIndex("notes", "notebookId", id);
  const timestamp = Date.now();
  for (const note of notes) {
    if (!note.deleted) {
      note.deleted = true;
      note.modified = timestamp;
      note.version = (note.version || 0) + 1;
      note.synced = false;
      await db.put("notes", note);
    }
  }

  console.log(`Notebook deleted: ${id} (with ${notes.length} notes)`);
  return _openNotebook(notebook);
}

export async function purgeNotebook(id) {
  const notebook = await db.get("notebooks", id);
  if (!notebook) return;
  assertManageable(notebook, "purgeNotebook");

  const notes = await db.getAllFromIndex("notes", "notebookId", id);
  for (const note of notes) {
    await purgeNote(note.id);
  }

  const stub = {
    id: notebook.id,
    title: notebook.title,
    purged: true,
    deleted: true,
    synced: false,
    modified: Date.now(),
    lastSyncedEtag: notebook.lastSyncedEtag,
  };

  await db.put("notebooks", stub);
  console.log("Notebook purged (stubbed):", id);
}

export async function permanentlyDeleteNotebook(id) {
  await db.delete("notebooks", id);
  console.log("Notebook permanently deleted from DB:", id);
}

// ─── Note Operations ──────────────────────────────────────────────────────────

export async function createNote({ title, notebookId = null }) {
  if (notebookId) assertEditable(await db.get("notebooks", notebookId), "createNote");
  const note = {
    id: generateId(),
    notebookId,
    title,
    content: "",
    strokes: [],
    media: [],
    deletedMedia: [],
    formatVersion: 1,
    background: "none",
    created: Date.now(),
    modified: Date.now(),
    version: 1,
    synced: false,
    lastSyncedEtag: null,
    deleted: false,
    tags: [],
    tasks: [],
    penPresets: null,
    pdfSource: null,
    recognition: null,
    deletedStrokes: [],
    recordings: [],
    deletedRecordings: [],
  };

  await _saveNoteSplit(note);
  console.log("Note created:", note.id);
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent("note-created", { detail: { noteId: note.id } }));
  return note;
}

/**
 * Get all non-deleted notes as index entries (no strokes/content).
 * Used for overview rendering — fast, no decryption needed.
 */
export async function getAllNotes() {
  const hidden = await _hiddenNotebookIds();
  const notes = await db.getAll("notes");
  return notes
    .filter((n) => !n.deleted && !hidden.has(n.notebookId))
    .sort((a, b) => b.modified - a.modified);
}

/**
 * Get all notes including tombstones, index only.
 * The sync layer lazy-loads content via getNoteContent() for notes it needs to upload.
 */
export async function getAllNotesForSync() {
  if (!db) await initStorage();
  return db.getAll("notes");
}

/**
 * Get lightweight sync metadata for all notes.
 * With the split schema, the "notes" store IS the metadata — no projection needed.
 */
export async function getAllNoteMetadataForSync() {
  if (!db) await initStorage();
  return db.getAll("notes");
}

/**
 * Get index entries for all notes in a notebook (non-deleted).
 * Overview uses these — no content/strokes loaded.
 */
export async function getNotesByNotebook(notebookId) {
  if ((await _hiddenNotebookIds()).has(notebookId)) return [];
  const notes = await db.getAllFromIndex("notes", "notebookId", notebookId);
  return notes.filter((n) => !n.deleted).sort((a, b) => b.modified - a.modified);
}

/**
 * Get index entries for quick notes (no notebook), non-deleted.
 */
export async function getQuickNotes() {
  const allNotes = await db.getAll("notes");
  return allNotes
    .filter((n) => !n.deleted && n.notebookId === null)
    .sort((a, b) => b.modified - a.modified);
}

/**
 * Get a full note (index + content merged, content decrypted).
 * Used when opening a note for editing.
 */
export async function getNote(id) {
  const [index, content] = await Promise.all([db.get("notes", id), db.get("noteContent", id)]);
  if (!index) return null;

  const merged = mergeNote(index, content);
  const decrypted = await decryptNoteIfNeeded(merged);
  if (decrypted) decrypted.tasks = decrypted.tasks || [];
  return decrypted;
}

/**
 * Get only the content record for a note (for sync upload).
 * Returns the raw stored form — sync layer handles Nextcloud encryption separately.
 */
export async function getNoteContent(id) {
  return db.get("noteContent", id);
}

/**
 * Get the full note (index + content merged) WITHOUT decryption.
 * Safe to call from a Web Worker where the encryption key is unavailable.
 * The sync layer handles Nextcloud-level encryption separately.
 */
export async function getRawNote(id) {
  const [index, content] = await Promise.all([db.get("notes", id), db.get("noteContent", id)]);
  if (!index) return null;
  const merged = mergeNote(index, content);
  if (merged) merged.tasks = merged.tasks || [];
  return merged;
}

/**
 * Get the index entry only (no content). Cheap — used where content isn't needed.
 */
export async function getNoteIndex(id) {
  return db.get("notes", id);
}

export async function updateNote(id, updates) {
  const existing = await getNote(id);
  if (!existing) throw new Error("Note not found");
  assertEditable(await notebookOfNote(existing), "updateNote");

  const updated = {
    ...existing,
    ...versionedUpdates(existing, updates),
    modified: Date.now(),
    version: (existing.version || 0) + 1,
    synced: false,
  };

  await _saveNoteSplit(updated);
  console.log("Note updated:", id);
  if (typeof window !== "undefined")
    window.dispatchEvent(
      new CustomEvent("datachange", { detail: { noteId: id, source: "local" } }),
    );
  return updated;
}

/**
 * API-compatible counterpart to the WebDAV backend's coalescing writer.
 *
 * Native builds write strokes through StorageWorker (off-thread IndexedDB),
 * which drains far faster than strokes arrive, so there is no backlog to
 * collapse and nothing to coalesce. This exists purely so modules shared with
 * the Nextcloud build can import the same name — see storage.webdav.js for the
 * implementation that actually coalesces.
 */
export async function updateNoteCoalesced(id, updates) {
  await updateNote(id, updates);
}

/**
 * No-op on native: the sync checks the root itself (sharing/nativeSharing.js).
 * The Nextcloud app checks it when sharing is switched on in Settings.
 * @returns {Promise<{moved: boolean}>}
 */
export async function guardRootForSharing() {
  return { moved: false };
}

/** No-op on native: IndexedDB writes are awaited directly by their callers. */
export async function flushNoteWrites() {}

// Live updates of the open note read the server directly only on the Nextcloud
// build (storage.webdav.js). Native learns of remote changes through a sync
// (autoSync.syncIfNotebookChanged), so these exist only so shared modules can
// import the same names. Each stub keeps the parameters of its storage.webdav.js
// counterpart (unused here), so a caller written against one build type-checks
// against the other: change both together.

/**
 * @param {string} _id
 * @returns {Promise<null>} never a change: native has no server look of its own
 */
export async function remoteNoteChange(_id) {
  return null;
}

/**
 * @param {string} _id
 * @param {string|null} _etag
 * @returns {boolean} false: there is no tracked etag to be unchanged against
 */
export function noteSyncUnchanged(_id, _etag) {
  return false;
}

/**
 * @param {string} _id
 * @returns {Promise<null>} native reads the note through takeInStoredNote()
 */
export async function readNoteForLiveUpdate(_id) {
  return null;
}

/**
 * @param {string} _id
 * @param {{etag: string|null, base: string}} _seen
 */
export function adoptRemoteNote(_id, _seen) {}
// Native takes the stored note in through the editor's storage worker (TAKE_IN)
export async function takeInStoredNote() {
  return null;
}
export async function readStoredNoteText() {
  return null;
}

export async function deleteNote(id) {
  const note = await db.get("notes", id);
  if (!note) throw new Error("Note not found");
  assertManageable(await notebookOfNote(note), "deleteNote");

  note.deleted = true;
  note.modified = Date.now();
  note.version = (note.version || 0) + 1;
  note.synced = false;

  await db.put("notes", note);
  console.log("Note deleted:", id);
  return note;
}

export async function moveNote(noteId, targetNotebookId) {
  const note = await db.get("notes", noteId);
  if (!note) throw new Error("Note not found");
  // Out of a shared notebook or into one: neither is the recipient's to do
  assertManageable(await notebookOfNote(note), "moveNote");
  assertManageable(await notebookOfNote({ notebookId: targetNotebookId }), "moveNote");

  const previousNotebookId = note.notebookId ?? null;
  if (previousNotebookId === (targetNotebookId ?? null)) return;

  const updated = {
    ...note,
    notebookId: targetNotebookId ?? null,
    previousNotebookId,
    modified: Date.now(),
    version: (note.version || 0) + 1,
    synced: false,
    lastSyncedEtag: null,
  };
  await db.put("notes", updated);
  console.log(`Note moved: ${noteId} from ${previousNotebookId} to ${targetNotebookId}`);
}

export async function copyNote(noteId, targetNotebookId) {
  const note = await getNote(noteId);
  if (!note) throw new Error("Note not found");
  assertManageable(await notebookOfNote(note), "copyNote");
  assertManageable(await notebookOfNote({ notebookId: targetNotebookId }), "copyNote");

  // Deep-copy media blobs, each file once: every page of an imported PDF is a
  // media item holding the same file as `pdfSource`
  const copies = new Map(); // old fileId -> new fileId
  // A file that cannot be read (another key, damaged) is kept by reference, as a missing one
  const readable = (fileId) =>
    getFile(fileId).catch((error) => {
      if (isUnreadableFileError(error)) return null;
      throw error;
    });
  const copyFile = async (fileId) => {
    // A blank page has no file (null is not an IndexedDB key: getFile would throw)
    if (!fileId) return fileId ?? null;
    if (!copies.has(fileId)) {
      const blob = await readable(fileId);
      copies.set(fileId, blob ? await saveFile(blob) : fileId);
    }
    return copies.get(fileId);
  };
  const newMedia = [];
  for (const item of note.media || []) {
    newMedia.push({ ...item, fileId: await copyFile(item.fileId) });
  }

  const newPdfSource = note.pdfSource ? await copyFile(note.pdfSource) : (note.pdfSource ?? null);

  // Deep-copy recording blobs so the copy doesn't share fileIds with the original
  // (purging one note would otherwise delete the other's audio).
  const newRecordings = [];
  for (const rec of note.recordings || []) {
    const blob = rec.fileId ? await readable(rec.fileId) : null;
    const newFileId = blob ? await saveFile(blob) : rec.fileId;
    newRecordings.push({ ...rec, fileId: newFileId });
  }

  const now = Date.now();
  const newNote = {
    ...note,
    id: generateId(),
    notebookId: targetNotebookId ?? null,
    media: newMedia,
    recordings: newRecordings,
    pdfSource: newPdfSource,
    previousNotebookId: undefined,
    deletedMedia: [],
    synced: false,
    lastSyncedEtag: null,
    version: 1,
    created: now,
    modified: now,
  };
  delete newNote.previousNotebookId;

  await _saveNoteSplit(newNote);
  console.log(`Note copied: ${noteId} → ${newNote.id} into ${targetNotebookId}`);
  return newNote;
}

export async function clearNoteMoveFlag(id) {
  const note = await db.get("notes", id);
  if (!note) return;
  delete note.previousNotebookId;
  await db.put("notes", note);
}

/**
 * Collect every local blob fileId a note references: media, pdfSource, and
 * recording files. Used to clean up the "files" store when a note is destroyed.
 * Uses getNote() so encrypted media/recordings are decrypted to plain arrays
 * (the raw content record stores them as opaque {data,iv} blobs with no fileIds).
 * Falls back to the raw content record if decryption is unavailable (app locked).
 */
async function collectNoteBlobIds(id) {
  const ids = new Set();
  let note = null;
  try {
    note = await getNote(id);
  } catch (_e) {
    // App locked / corrupted — fall back to whatever is readable in raw content.
    note = await getRawNote(id);
  }
  if (!note) return ids;

  if (Array.isArray(note.media)) {
    for (const item of note.media) if (item?.fileId) ids.add(item.fileId);
  }
  if (note.pdfSource) ids.add(note.pdfSource);
  if (Array.isArray(note.recordings)) {
    for (const rec of note.recordings) if (rec?.fileId) ids.add(rec.fileId);
  }
  return ids;
}

export async function purgeNote(id) {
  const index = await db.get("notes", id);
  if (!index) return;
  assertManageable(await notebookOfNote(index), "purgeNote");

  // Delete all local blob files this note references (media, PDF, recordings).
  try {
    for (const fileId of await collectNoteBlobIds(id)) {
      await deleteFile(fileId);
    }
  } catch (e) {
    console.warn("[Storage] Could not clean up blobs during purge:", e);
  }

  // Delete content record (and the merge baseline, which is content too)
  await Promise.all([db.delete("noteContent", id), db.delete("noteBase", id)]);

  // Replace index with a minimal stub
  const stub = {
    id: index.id,
    notebookId: index.notebookId,
    purged: true,
    deleted: true,
    synced: false,
    modified: Date.now(),
    lastSyncedEtag: index.lastSyncedEtag,
    _currentFileEtag: index._currentFileEtag,
  };
  await db.put("notes", stub);
  console.log("Note purged (stubbed):", id);
}

/** Drop every local record of the given notes in one transaction. */
async function _deleteNoteRecords(ids) {
  const tx = db.transaction(["notes", "noteContent", "noteBase"], "readwrite");
  await Promise.all([
    ...ids.flatMap((id) => [
      tx.objectStore("notes").delete(id),
      tx.objectStore("noteContent").delete(id),
      tx.objectStore("noteBase").delete(id),
    ]),
    tx.done,
  ]);
}

export async function permanentlyDeleteNote(id) {
  await _deleteNoteRecords([id]);
  console.log("Note permanently deleted from DB:", id);
}

export async function permanentlyDeleteNotesInNotebook(notebookId) {
  const notes = await db.getAllFromIndex("notes", "notebookId", notebookId);
  await _deleteNoteRecords(notes.map((note) => note.id));
  console.log(`Permanently deleted ${notes.length} notes for notebook ${notebookId}`);
}

// ─── Recycle Bin ──────────────────────────────────────────────────────────────

// Recipients have no recycle bin for notebooks that are not theirs: what the owner
// deleted is the owner's to restore or purge.

export async function getDeletedNotebooks() {
  const all = await db.getAll("notebooks");
  return _openNotebooks(
    all
      .filter((n) => n.deleted && !n.purged && !isShared(n))
      .sort((a, b) => b.modified - a.modified),
  );
}

export async function getDeletedNotes() {
  const [notebooks, all] = await Promise.all([db.getAll("notebooks"), db.getAll("notes")]);
  const sharedIds = new Set(notebooks.filter(isShared).map((nb) => nb.id));
  return all
    .filter((n) => n.deleted && !n.purged && !sharedIds.has(n.notebookId))
    .sort((a, b) => b.modified - a.modified);
}

export async function restoreNotebook(id) {
  const notebook = await db.get("notebooks", id);
  if (!notebook) throw new Error("Notebook not found");
  assertManageable(notebook, "restoreNotebook");

  notebook.deleted = false;
  notebook.modified = Date.now();
  notebook.version = (notebook.version || 0) + 1;
  notebook.synced = false;

  await db.put("notebooks", notebook);
  console.log("Notebook restored:", id);
  return _openNotebook(notebook);
}

export async function restoreNote(id) {
  const note = await db.get("notes", id);
  if (!note) throw new Error("Note not found");
  assertManageable(await notebookOfNote(note), "restoreNote");

  note.deleted = false;
  note.modified = Date.now();
  note.version = (note.version || 0) + 1;
  note.synced = false;

  await db.put("notes", note);
  console.log("Note restored:", id);
  return note;
}

// ─── File/Blob Operations ─────────────────────────────────────────────────────

export async function saveFile(blob, id = null) {
  const fileId = id || generateId();
  const mimeType = blob.type;

  // Blobs are stored as-is rather than unwrapped to an ArrayBuffer first.
  // IndexedDB stores Blobs natively (usually by reference to the browser's own
  // blob store), so the previous blob.arrayBuffer() hop bought nothing and cost
  // a full extra copy of the payload in JS heap — on a 1000-page PDF that is
  // ~80MB of transient allocation per file, which is what OOM-killed the WebView
  // renderer mid-sync on low-end Android. getFile already reads back either
  // shape, so records written by older versions still load unchanged.
  // `size` is recorded so getFileStats can sum the store without touching
  // the Blob itself. `type` and `size` describe the file, not its encrypted form.
  const key = await _localEncryptionKey("save file");
  await db.put("files", {
    id: fileId,
    data: key ? await encryptBlob(key, blob) : blob,
    type: mimeType,
    size: blob.size,
    created: Date.now(),
    ...(key ? { encrypted: true } : {}),
  });
  if (mimeType === "application/pdf" && typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent("pdfstored", { detail: { fileId } }));
  return fileId;
}

/**
 * @throws when the file is stored encrypted and cannot be decrypted: the app is locked
 *   (an Error, as everywhere else), or the file was encrypted with another key or is
 *   damaged (a CryptoError: see isUnreadableFileError). A loop over many files should
 *   skip the second kind; the first means nothing can be read right now.
 */
export async function getFile(id) {
  // null/undefined is not a valid IndexedDB key: db.get would reject (DataError)
  if (id === null || id === undefined) return null;
  const record = await db.get("files", id);
  return record ? _readFileRecord(record) : null;
}

/**
 * Is this the error of getFile for a file that will never be readable with this key
 * (encrypted with another one, or damaged)? Not for a locked app.
 */
export function isUnreadableFileError(error) {
  return error?.name === "CryptoError";
}

/**
 * The MIME type and size of a stored file, without reading or decrypting its content:
 * what getFile's Blob would report as `type` and `size`. null when there is no such file.
 * @returns {Promise<{type: string, size: number|undefined}|null>}
 */
export async function getFileInfo(id) {
  if (id === null || id === undefined) return null;
  const record = await db.get("files", id);
  if (!record) return null;
  const fallback = record.type || "application/octet-stream";
  if (record.encrypted) return { type: fallback, size: record.size };
  const tag = Object.prototype.toString.call(record.data);
  if (tag === "[object ArrayBuffer]" || ArrayBuffer.isView(record.data)) {
    return { type: fallback, size: record.data.byteLength };
  }
  return { type: record.data?.type ?? "", size: record.data?.size ?? record.size };
}

async function _readFileRecord(record) {
  if (record.encrypted) {
    const { getEncryptionKey } = await import("./masterPassword.js");
    const plain = await decryptBlob(getEncryptionKey(), record.data);
    return plain.slice(0, plain.size, record.type || "application/octet-stream");
  }
  // Records written before saveFile stored Blobs directly hold an ArrayBuffer;
  // wrap those so every caller gets a Blob regardless of when the file was
  // saved. Branded via the toString tag rather than `instanceof`, which is
  // false for a buffer that crossed a realm boundary (a WebView/worker/iframe
  // hand-off) and would silently return the raw buffer to callers expecting a
  // Blob. ArrayBuffer.isView does not cover a bare ArrayBuffer, hence the tag.
  const tag = Object.prototype.toString.call(record.data);
  if (tag === "[object ArrayBuffer]" || ArrayBuffer.isView(record.data)) {
    return new Blob([record.data], { type: record.type || "application/octet-stream" });
  }
  return record.data;
}

/** The stored PDFs. A cursor, so that no more than one record is held at a time. */
export async function listPdfFileIds() {
  const ids = [];
  let cursor = await db.transaction("files").store.openCursor();
  while (cursor) {
    if (cursor.value.type === "application/pdf") ids.push(cursor.value.id);
    cursor = await cursor.continue();
  }
  return ids;
}

export async function checkFileExists(id) {
  return (await db.count("files", id)) > 0;
}

export async function deleteFile(id) {
  await db.delete("files", id);
}

// No-op in Tauri build — blobs are stored in IndexedDB via saveFile/getFile.
// In NC build this is replaced by storage.webdav.js which uploads to WebDAV.
export async function saveMediaForNote(_blob, _filename, _noteId, _notebookId) {}
// NC-only (storage.webdav.js): the files the note's server folder lacks. The
// Tauri build uploads through sync, so nothing is missing here.
export async function missingNoteMedia(_noteId, _notebookId, _fileIds) {
  return [];
}
// No-op in Tauri build — orphaned server media is cleaned by cleanupOrphanedMedia
// during sync. In NC build this is replaced by storage.webdav.js.
export async function cleanupNoteMedia(_noteId, _notebookId, _validFileIds) {}
// NC-only: returns a direct URL for a file. Always null in Tauri build.
export function getFileUrl(_id) {
  return null;
}
export function registerPendingUpload(_fileId, _promise) {}
export async function waitForFileUrl(_id) {
  return null;
}

// ─── Recognition jobs ─────────────────────────────────────────────────────────
//
// Local-only, deliberately outside the note record. A job holds partial work
// (completed bands) that must survive a restart without ever being mistaken for
// a finished recognition.

/** Read every persisted recognition job. */
export async function getRecognitionJobs() {
  const jobs = await Promise.all(
    (await db.getAll("recognitionJobs")).map(async (job) => {
      if (!_isSealed(job.bandResults)) return job;
      try {
        return { ...job, bandResults: await _unseal(job.bandResults) };
      } catch {
        return null; // sealed with a key this device no longer has: nothing to resume
      }
    }),
  );
  return jobs.filter(Boolean);
}

/** Insert or replace one job. */
export async function saveRecognitionJob(job) {
  // The bands done so far are text from the note: encrypted like the note
  const key = job.bandResults ? await _localEncryptionKey("save recognition job") : null;
  const { encryptObject } = await import("./encryption.js");
  await db.put(
    "recognitionJobs",
    key ? { ...job, bandResults: await encryptObject(job.bandResults, key) } : job,
  );
  return job;
}

/** Remove one job by id. */
export async function deleteRecognitionJob(id) {
  await db.delete("recognitionJobs", id);
}

/** Remove every persisted job. */
export async function clearRecognitionJobs() {
  await db.clear("recognitionJobs");
}

// ─── Merge baselines ──────────────────────────────────────────────────────────
//
// The text of a note as of the last state known to be on the server and
// acknowledged by this device — the common ancestor for the three-way text
// merge (textMerge.js). Local-only: never uploaded, never backed up, never
// merged into note objects. Written at sync boundaries only (after an upload,
// after a downloaded note is saved) — never by local edits, etag-only updates
// or a backup restore. Kept while a note sits in the trash; removed together
// with the note's content record on every path that finally drops it.

/**
 * Read a note's merge baseline.
 * @returns {Promise<string|null>} null when there is none, or when it is encrypted
 *   and the app is locked (the merge then falls back to the baseline-less path)
 */
export async function getNoteBase(noteId) {
  const row = await db.get("noteBase", noteId);
  if (!row) return null;
  if (!row.encrypted) return typeof row.content === "string" ? row.content : null;

  const { getEncryptionKey, isAppUnlocked } = await import("./masterPassword.js");
  if (!isAppUnlocked()) return null;
  const { decryptObject } = await import("./encryption.js");
  try {
    const text = await decryptObject(row.content, getEncryptionKey());
    return typeof text === "string" ? text : null;
  } catch (e) {
    console.warn("[Storage] Could not decrypt merge baseline for", noteId, e);
    return null;
  }
}

/**
 * Record the text the server now holds for a note. A baseline that cannot be
 * stored safely (encryption on but the app locked) is removed instead: a stale
 * one would make the next merge treat unrelated differences as edits.
 */
export async function setNoteBase(noteId, content) {
  if (typeof content !== "string") return;
  try {
    if (!(await isLocalEncryptionEnabled())) {
      await db.put("noteBase", { id: noteId, content, encrypted: false });
      return;
    }
    const { getEncryptionKey, isAppUnlocked } = await import("./masterPassword.js");
    if (!isAppUnlocked()) {
      await db.delete("noteBase", noteId);
      return;
    }
    const { encryptObject } = await import("./encryption.js");
    await db.put("noteBase", {
      id: noteId,
      content: await encryptObject(content, getEncryptionKey()),
      encrypted: true,
    });
  } catch (e) {
    console.warn("[Storage] Could not store merge baseline for", noteId, e);
    await db.delete("noteBase", noteId).catch(() => {});
  }
}

export async function deleteNoteBase(noteId) {
  await db.delete("noteBase", noteId);
}

/** Safety net: drop baselines whose note is gone or reduced to a purge stub. */
async function _sweepOrphanedNoteBases() {
  const ids = await db.getAllKeys("noteBase");
  const indexes = await Promise.all(ids.map((id) => db.get("notes", id)));
  const orphans = ids.filter((_, i) => !indexes[i] || indexes[i].purged);
  await Promise.all(orphans.map((id) => db.delete("noteBase", id)));
}

// ─── Settings ─────────────────────────────────────────────────────────────────

export async function getSetting(key) {
  const setting = await db.get("settings", key);
  return setting ? setting.value : null;
}

export async function setSetting(key, value) {
  await db.put("settings", { key, value });
}

export async function getStorageVersion() {
  return (await getSetting("storageVersion")) || 1;
}

export async function setStorageVersion(version) {
  await setSetting("storageVersion", version);
}

// ─── Sync-oriented save functions ─────────────────────────────────────────────

/**
 * Save or update a note from sync.
 * The note object is a full merged note (index + content fields together).
 * Splits into both stores. Dispatches datachange.
 */
export async function saveNote(note, options = {}) {
  const { skipEncryption = false } = options;
  await _saveNoteSplit(note, { skipEncryption });
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent("datachange", { detail: { noteId: note.id } }));
}

export async function saveNotebook(notebook) {
  await db.put("notebooks", await _sealNotebook(notebook));
}

// A notebook's description is the user's text, so it is encrypted like a note's
// content; its name stays readable for the overview, like a note's title.

/** The record to store: the description encrypted when local encryption is on. */
async function _sealNotebook(notebook) {
  if (typeof notebook.description !== "string" || notebook.description === "") return notebook;
  const key = await _localEncryptionKey("save notebook");
  if (!key) return notebook;
  const { encryptObject } = await import("./encryption.js");
  return { ...notebook, description: await encryptObject(notebook.description, key) };
}

/** The record as the app uses it. A description that cannot be decrypted reads as empty. */
async function _openNotebook(notebook) {
  if (!notebook || !_isSealed(notebook.description)) return notebook;
  try {
    return { ...notebook, description: await _unseal(notebook.description) };
  } catch (error) {
    console.warn(`[Storage] Cannot read the description of notebook ${notebook.id}:`, error);
    return { ...notebook, description: "" };
  }
}

function _openNotebooks(notebooks) {
  return Promise.all(notebooks.map(_openNotebook));
}

/**
 * Update only lastSyncedEtag + synced on the index — no datachange event,
 * no content write. Used after uploads and for the etag oscillation fix.
 * @param {number} [expectedModified] - The note's `modified` timestamp at the time
 *   the etag was obtained. If the note was edited since (timestamps differ), only
 *   the etag is updated and `synced` is left untouched — flipping it to true would
 *   mask the mid-sync edit and it would never be uploaded.
 */
export async function updateNoteEtag(noteId, etag, expectedModified) {
  const note = await db.get("notes", noteId);
  if (!note) return;
  note.lastSyncedEtag = etag;
  if (expectedModified === undefined || note.modified === expectedModified) {
    note.synced = true;
    // The restored version has reached the server; from here on it merges
    // like any other edit.
    delete note.restoredAt;
  }
  await db.put("notes", note);
}

/**
 * Give up a note's unsynced local changes: the next sync treats the note as
 * clean but out of date, so the server's version replaces it (or, if the owner
 * purged the note meanwhile, the local copy is dropped). Used for changes a
 * shared notebook no longer allows to be saved.
 */
export async function discardLocalChanges(noteId) {
  const note = await db.get("notes", noteId);
  if (!note) return;
  note.synced = true;
  note.lastSyncedEtag = null;
  delete note.restoredAt;
  await db.put("notes", note);
}

/**
 * Forget what is known about the sync server: every own note and notebook counts
 * as "not yet uploaded" again, and the etags of the old server are dropped.
 *
 * For when the sync provider is switched (Nextcloud to OneDrive). An etag is
 * only meaningful to the server that issued it; kept, it would make the engine
 * believe it is in step with a server it has never talked to. What the user
 * wrote (content, title, timestamps, version) is not touched, so the next sync
 * uploads it all and, where the new server already holds data, merges as it
 * does on a new device.
 *
 * Notebooks shared by someone else, and the notes in them, belong to Nextcloud
 * and are left as they are. Writes go straight to the stores, like
 * updateNoteEtag: no datachange event for a change nobody sees.
 */
export async function resetSyncState() {
  if (!db) await initStorage();
  // Read and write in one transaction: a note saved meanwhile is not overwritten with a stale copy
  const tx = db.transaction(["notebooks", "notes", "noteBase"], "readwrite");
  const nbStore = tx.objectStore("notebooks");
  const noteStore = tx.objectStore("notes");
  const baseStore = tx.objectStore("noteBase");
  const [notebooks, notes, noteBaseKeys] = await Promise.all([
    nbStore.getAll(),
    noteStore.getAll(),
    baseStore.getAllKeys(),
  ]);
  const sharedNotebookIds = new Set(
    notebooks.filter((nb) => nb.origin === "shared").map((nb) => nb.id),
  );
  const sharedNoteIds = new Set(
    notes.filter((n) => n.notebookId && sharedNotebookIds.has(n.notebookId)).map((n) => n.id),
  );

  for (const notebook of notebooks) {
    if (sharedNotebookIds.has(notebook.id)) continue;
    if (notebook.synced === false && notebook.lastSyncedEtag == null) continue;
    notebook.synced = false;
    notebook.lastSyncedEtag = null;
    await nbStore.put(notebook);
  }
  for (const note of notes) {
    if (note.notebookId && sharedNotebookIds.has(note.notebookId)) continue;
    const movedHere = note.previousNotebookId !== undefined;
    if (note.synced === false && note.lastSyncedEtag == null && !movedHere) continue;
    note.synced = false;
    note.lastSyncedEtag = null;
    // A move not yet synced is the old server's business: on the new one the note
    // never lived at its old place, so no delete or move tombstone goes there
    // (review 2026-12-02, #4)
    delete note.previousNotebookId;
    await noteStore.put(note);
  }
  for (const noteId of noteBaseKeys) {
    if (sharedNoteIds.has(noteId)) continue;
    await baseStore.delete(noteId);
  }
  await tx.done;
}

// ─── Utility ──────────────────────────────────────────────────────────────────

/**
 * Counts of what the user owns. Notebooks shared with them, and the notes in
 * those, belong to their owners and are not counted.
 */
export async function getStorageStats() {
  const allNotebooks = await getAllNotebooks();
  const sharedIds = new Set(allNotebooks.filter(isShared).map((n) => n.id));
  const notes = (await getAllNotes()).filter((n) => !sharedIds.has(n.notebookId));
  return {
    notebookCount: allNotebooks.length - sharedIds.size,
    noteCount: notes.length,
    quickNoteCount: notes.filter((n) => !n.notebookId).length,
  };
}

/**
 * Size of the binary blob store: how many files it holds and their byte sum.
 * Used for the backup size estimate; blob sizes are read off the stored Blob
 * (or buffer, for records written before saveFile stored Blobs directly).
 */
export async function getFileStats() {
  // One record at a time through a cursor. getAll() would materialise every
  // record at once, and records written before saveFile stored Blobs directly
  // hold an ArrayBuffer, so a large legacy corpus would land in the JS heap
  // in full just to be measured. Newer records carry `size`, so their Blob is
  // never touched.
  let count = 0;
  let bytes = 0;
  let cursor = await db.transaction("files").store.openCursor();
  while (cursor) {
    const record = cursor.value;
    bytes += record?.size ?? record?.data?.size ?? record?.data?.byteLength ?? 0;
    count++;
    cursor = await cursor.continue();
  }
  return { count, bytes };
}

export async function clearAllData() {
  await Promise.all([
    db.clear("notebooks"),
    db.clear("notes"),
    db.clear("noteContent"),
    db.clear("noteBase"),
    db.clear("files"),
    db.clear("settings"),
  ]);
  console.log("All data cleared");
}

export async function purgeLocalData() {
  if (!db) throw new Error("Database not initialized. Call initStorage() first.");

  // Clear notes/notebooks/content AND the binary blob store — leaving "files"
  // behind would orphan every image, PDF, and recording in IndexedDB.
  // "settings" is intentionally kept (credentials, encryption config).
  await Promise.all([
    db.clear("notebooks"),
    db.clear("notes"),
    db.clear("noteContent"),
    db.clear("noteBase"),
    db.clear("files"),
  ]);

  const [nb, n, f] = await Promise.all([
    db.getAll("notebooks"),
    db.getAll("notes"),
    db.getAll("files"),
  ]);
  if (nb.length > 0 || n.length > 0 || f.length > 0)
    throw new Error("Purge failed: Data still exists!");
}

export async function isLocalEncryptionEnabled() {
  return (await getSetting("encrypt_local_data")) ?? false;
}

export async function fixCorruptedNotes() {
  console.log("[Storage] Scanning for corrupted notes...");
  const allContent = await db.getAll("noteContent");
  let fixed = 0;
  let skipped = 0;

  for (const content of allContent) {
    try {
      const hasEncryptedContent =
        content.content &&
        typeof content.content === "object" &&
        content.content.data &&
        content.content.iv;
      const hasEncryptedStrokes =
        content.strokes &&
        typeof content.strokes === "object" &&
        content.strokes.data &&
        content.strokes.iv;

      const index = await db.get("notes", content.id);
      if (!index) continue;

      if ((hasEncryptedContent || hasEncryptedStrokes) && !index.encrypted) {
        await db.put("notes", { ...index, encrypted: true });
        fixed++;
        console.log(`[Storage] Fixed encrypted flag for note ${content.id}`);
      } else {
        skipped++;
      }
    } catch (error) {
      console.error(`[Storage] Failed to check note ${content.id}:`, error);
    }
  }

  console.log(`[Storage] Corruption scan complete: ${fixed} fixed, ${skipped} skipped`);
  return { fixed, skipped };
}

// ─── Converting stored data when local encryption is switched on or off ───────
// Driven by localEncryption.js, one record at a time. Each call brings one
// record in line with the setting and answers:
//   "converted" | "unchanged" (already in line, or gone)
//   "unreadable" (sealed with a key this device no longer has; left as it is)
// and throws when it could not be stored, the record being left as it was.

export async function listStoredNoteIds() {
  return (await db.getAll("notes")).filter((n) => !n.purged).map((n) => n.id);
}

export async function listStoredFileIds() {
  return db.getAllKeys("files");
}

export async function convertFileEncryption(id) {
  const record = await db.get("files", id);
  const key = await _localEncryptionKey("convert file");
  if (!record || Boolean(record.encrypted) === Boolean(key)) return "unchanged";

  let plain;
  try {
    plain = await _readFileRecord(record);
  } catch (error) {
    if (!record.encrypted || error?.name !== "CryptoError") throw error;
    return "unreadable";
  }
  const { encrypted: _encrypted, ...converted } = { ...record, data: plain, size: plain.size };
  if (key) {
    converted.data = await encryptBlob(key, plain);
    converted.encrypted = true;
    // The original is about to be replaced: be sure the copy opens, and is the same
    if (!(await _sameBytes(await decryptBlob(key, converted.data), plain)))
      throw new Error(`Encrypted copy of file ${id} does not match the original`);
  }

  const tx = db.transaction("files", "readwrite");
  // A file never changes under its id, but it may have been deleted meanwhile
  const exists = Boolean(await tx.store.get(id));
  if (exists) await tx.store.put(converted);
  await tx.done;
  return exists ? "converted" : "unchanged";
}

/**
 * Drop files that are still encrypted, for when the key is gone for good (master
 * password reset). Nobody can open them any more, and while they exist a sync or
 * a restore takes them for present and does not bring back a readable copy.
 */
export async function deleteUnreadableFiles() {
  let count = 0;
  for (const id of await db.getAllKeys("files")) {
    if (!(await db.get("files", id))?.encrypted) continue;
    await db.delete("files", id);
    count++;
  }
  return count;
}

export async function convertNoteEncryption(id) {
  await _convertNoteBase(id);
  // An editor or a sync may save the note while it is being encrypted, which
  // cannot happen inside a transaction: start again with what they stored
  for (let attempt = 0; attempt < 5; attempt++) {
    const [index, content] = await Promise.all([db.get("notes", id), db.get("noteContent", id)]);
    const key = await _localEncryptionKey("convert note");
    if (!index || !content || Boolean(index.encrypted) === Boolean(key)) return "unchanged";

    let converted;
    if (key) {
      converted = await _encryptContent(content);
      delete converted._encrypted;
    } else {
      converted = await _decryptContentRecord(content);
      if (!converted) return "unreadable";
    }

    const tx = db.transaction(["notes", "noteContent"], "readwrite");
    const current = await tx.objectStore("notes").get(id);
    const same =
      current &&
      ["modified", "version", "lastSyncedEtag", "encrypted"].every((f) => current[f] === index[f]);
    if (same) {
      await Promise.all([
        tx.objectStore("notes").put({ ...current, encrypted: Boolean(key) }),
        tx.objectStore("noteContent").put(converted),
      ]);
    }
    await tx.done;
    if (same) return "converted";
  }
  throw new Error(`Note ${id} kept changing while it was converted`);
}

export async function listStoredNotebookIds() {
  return db.getAllKeys("notebooks");
}

/** Bring a notebook's description in line with the setting, without marking it as changed. */
export async function convertNotebookEncryption(id) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const notebook = await db.get("notebooks", id);
    if (!notebook) return "unchanged";
    const sealed = _isSealed(notebook.description);
    const enabled = await isLocalEncryptionEnabled();
    if (sealed === enabled || (!sealed && typeof notebook.description !== "string"))
      return "unchanged";

    let description;
    if (enabled) {
      description = (await _sealNotebook(notebook)).description;
      if (!_isSealed(description)) return "unchanged"; // empty
    } else {
      try {
        description = await _unseal(notebook.description);
      } catch {
        return "unreadable";
      }
    }

    const tx = db.transaction("notebooks", "readwrite");
    const current = await tx.store.get(id);
    const same = current && ["modified", "version"].every((f) => current[f] === notebook[f]);
    if (same) await tx.store.put({ ...current, description });
    await tx.done;
    if (same) return "converted";
  }
  throw new Error(`Notebook ${id} kept changing while it was converted`);
}

async function _convertNoteBase(id) {
  const row = await db.get("noteBase", id);
  if (!row || Boolean(row.encrypted) === (await isLocalEncryptionEnabled())) return;
  const text = await getNoteBase(id);
  // One that cannot be read is dropped: the merge then works without it
  if (text === null) await deleteNoteBase(id);
  else await setNoteBase(id, text);
}

/** A content record with its encrypted fields readable; null when one cannot be decrypted. */
async function _decryptContentRecord(content) {
  const plain = { ...content };
  for (const [field, value] of Object.entries(content)) {
    if (!_isSealed(value)) continue;
    try {
      plain[field] = await _unseal(value);
    } catch {
      return null;
    }
  }
  return plain;
}

/** Compared a piece at a time: a PDF may be larger than what fits in memory twice. */
async function _sameBytes(a, b) {
  if (a.size !== b.size) return false;
  const step = 1024 * 1024;
  for (let at = 0; at < a.size; at += step) {
    const [x, y] = await Promise.all([
      blobBytes(a.slice(at, at + step)),
      blobBytes(b.slice(at, at + step)),
    ]);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  }
  return true;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * The key to store data with: null when local encryption is off.
 * @throws when it is on but the app is locked, so nothing readable is stored
 */
async function _localEncryptionKey(action) {
  if (!(await isLocalEncryptionEnabled())) return null;
  const { getEncryptionKey, isAppUnlocked } = await import("./masterPassword.js");
  if (!isAppUnlocked()) throw new Error(`Cannot ${action} - app is locked`);
  return getEncryptionKey();
}

/** A value stored by encryptObject(). */
function _isSealed(value) {
  return Boolean(value) && typeof value.data === "string" && typeof value.iv === "string";
}

async function _unseal(value) {
  const { getEncryptionKey } = await import("./masterPassword.js");
  const { decryptObject } = await import("./encryption.js");
  let plain = await decryptObject(value, getEncryptionKey());
  // Some old media lists were encrypted twice
  if (_isSealed(plain)) plain = await decryptObject(plain, getEncryptionKey());
  return plain;
}

/**
 * Write a full note object to both "notes" (index) and "noteContent" stores.
 * Encrypts content fields when local encryption is enabled.
 */
async function _saveNoteSplit(note, { skipEncryption = false } = {}) {
  let { index, content } = splitNote(note);

  if (!skipEncryption) {
    content = await _encryptContent(content);
    // encrypted flag lives on the index so getAllNoteMetadataForSync can see it
    index.encrypted = content._encrypted;
    delete content._encrypted;
  }

  // Single transaction across both stores for atomicity
  const tx = db.transaction(["notes", "noteContent"], "readwrite");
  await Promise.all([
    tx.objectStore("notes").put(index),
    tx.objectStore("noteContent").put(content),
    tx.done,
  ]);
}

/**
 * Encrypt the content fields of a noteContent record if local encryption is on.
 * Returns the (possibly encrypted) content object, with a temporary `_encrypted`
 * boolean flag that _saveNoteSplit copies to the index entry.
 */
async function _encryptContent(content) {
  const shouldEncrypt = await isLocalEncryptionEnabled();
  if (!shouldEncrypt) return { ...content, _encrypted: false };

  const { getEncryptionKey, isAppUnlocked } = await import("./masterPassword.js");
  const { encryptObject } = await import("./encryption.js");

  // Fail closed: encryption is enabled, so never persist plaintext content. If we
  // cannot encrypt (locked, or a crypto error), abort the save and surface the
  // error instead of silently writing readable data with encrypted:false.
  if (!isAppUnlocked()) {
    throw new Error("Cannot encrypt note content - app is locked");
  }

  try {
    const key = getEncryptionKey();
    // Helper: skip encryption if the value is already an encrypted blob {data, iv}
    const isEncryptedBlob = (v) =>
      v && typeof v === "object" && typeof v.data === "string" && typeof v.iv === "string";

    return {
      ...content,
      content: isEncryptedBlob(content.content)
        ? content.content
        : await encryptObject(content.content || "", key),
      strokes: isEncryptedBlob(content.strokes)
        ? content.strokes
        : await encryptObject(content.strokes || [], key),
      media: isEncryptedBlob(content.media)
        ? content.media
        : await encryptObject(content.media || [], key),
      tasks: isEncryptedBlob(content.tasks)
        ? content.tasks
        : await encryptObject(content.tasks || [], key),
      recognition: isEncryptedBlob(content.recognition)
        ? content.recognition
        : content.recognition
          ? await encryptObject(content.recognition, key)
          : null,
      _encrypted: true,
    };
  } catch (error) {
    console.error("[Storage] Failed to encrypt note content:", error);
    throw new Error("Failed to encrypt note content - save aborted to avoid storing plaintext");
  }
}

/**
 * Decrypt a merged note object's content fields if needed.
 */
async function decryptNoteIfNeeded(note) {
  if (!note?.encrypted) return note;

  // The setting does not matter here: after switching encryption off, notes stay
  // readable until they are converted
  const { getEncryptionKey, isAppUnlocked } = await import("./masterPassword.js");
  const { decryptObject } = await import("./encryption.js");

  if (!isAppUnlocked()) {
    throw new Error("Cannot decrypt note - app is locked.");
  }

  try {
    const key = getEncryptionKey();

    let decryptedMedia = [];
    if (note.media && typeof note.media === "object" && note.media.data && note.media.iv) {
      let once = await decryptObject(note.media, key);
      // Guard against double-encryption: decrypt a second time if still an encrypted blob
      if (once && typeof once === "object" && once.data && once.iv) {
        once = await decryptObject(once, key);
      }
      decryptedMedia = Array.isArray(once) ? once : [];
    }

    let decryptedRecordings = [];
    if (
      note.recordings &&
      typeof note.recordings === "object" &&
      note.recordings.data &&
      note.recordings.iv
    ) {
      try {
        const once = await decryptObject(note.recordings, key);
        decryptedRecordings = Array.isArray(once) ? once : [];
      } catch (_e) {
        // Encrypted with a different device's key (cross-device sync artifact) — treat as empty
        console.warn(
          "[Storage] Could not decrypt recordings blob — dropping recordings for note",
          note.id,
        );
        decryptedRecordings = [];
      }
    } else if (Array.isArray(note.recordings)) {
      decryptedRecordings = note.recordings;
    }

    let decryptedTasks = [];
    if (note.tasks && typeof note.tasks === "object" && note.tasks.data && note.tasks.iv) {
      decryptedTasks = await decryptObject(note.tasks, key);
    } else if (note.tasks) {
      decryptedTasks = note.tasks;
    }

    let decryptedRecognition = null;
    if (note.recognition && typeof note.recognition === "object" && note.recognition.data) {
      decryptedRecognition = await decryptObject(note.recognition, key);
    } else if (note.recognition) {
      decryptedRecognition = note.recognition;
    }

    const _isEncryptedBlob = (v) =>
      v && typeof v === "object" && typeof v.data === "string" && typeof v.iv === "string";

    return {
      ...note,
      content: await decryptObject(note.content, key),
      strokes: await decryptObject(note.strokes, key),
      media: decryptedMedia,
      recordings: decryptedRecordings,
      tasks: decryptedTasks,
      recognition: decryptedRecognition,
      encrypted: undefined,
    };
  } catch (error) {
    console.error("[Storage] Failed to decrypt note:", error);
    throw new Error("Failed to decrypt note - invalid master password or corrupted data");
  }
}
