/**
 * src/modules/nextcloudSync.sync.test.js
 * Sync Logic (Incremental & Filtering), Edge Cases & Features, Purge Logic.
 * All exercise fullSync/syncNotes/syncNotebooks incremental behavior.
 */

import { fetch } from "@tauri-apps/plugin-http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockWebDAVServer, wireMockServer } from "./__fixtures__/mockWebDAVServer.js";
import { downloadAllData, fullSync, syncNotebooks, syncNotes } from "./nextcloudSync.js";
import { saveNote } from "./storage.js";
import { resetNextcloudAuthForTests } from "./sync_providers/nextcloud/nextcloudAuth.js";
import { getProvider } from "./sync_providers/registry.js";

// --- Mocks ---

// Mock Tauri HTTP plugin
vi.mock("@tauri-apps/plugin-http", () => ({
  fetch: vi.fn(),
}));

// Mock Tauri Opener
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

// Mock masterPassword (static import in nextcloudSync.js)
vi.mock("./masterPassword.js", () => ({
  isAppUnlocked: vi.fn(() => false),
  getEncryptionKey: vi.fn(() => null),
}));

// Mock encryption (static import in nextcloudSync.js)
vi.mock("./encryption.js", () => ({
  decryptObject: vi.fn(),
}));

// Mock Secure Storage
const mockSecureStorage = new Map();
vi.mock("./secureStorage.js", () => ({
  saveSecureCredential: vi.fn((key, value) => {
    mockSecureStorage.set(key, value);
    return Promise.resolve();
  }),
  getSecureCredential: vi.fn((key) => {
    return Promise.resolve(mockSecureStorage.get(key) || null);
  }),
  deleteSecureCredential: vi.fn((key) => {
    mockSecureStorage.delete(key);
    return Promise.resolve();
  }),
}));

// In-memory note store for tests — getNote reads from here
const mockNoteStore = new Map();

// Mock Storage Module (Partial)
vi.mock("./storage.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    saveFile: vi.fn(() => Promise.resolve("file-id")),
    getFile: vi.fn(() => Promise.resolve(new Blob(["test"], { type: "text/plain" }))),
    // The type and size of what getFile gives, as storage.js reads them without the content
    getFileInfo: vi.fn(async (id) => {
      const blob = await (await import("./storage.js")).getFile(id);
      return blob ? { type: blob.type, size: blob.size } : null;
    }),
    checkFileExists: vi.fn(() => Promise.resolve(false)),
    deleteFile: vi.fn(() => Promise.resolve()),
    permanentlyDeleteNote: vi.fn(),
    permanentlyDeleteNotebook: vi.fn(),
    permanentlyDeleteNotesInNotebook: vi.fn(),
    getSetting: vi.fn(() => Promise.resolve(null)),
    getStorageVersion: vi.fn(() => Promise.resolve(1)),
    isLocalEncryptionEnabled: vi.fn(() => Promise.resolve(false)),
    initStorage: vi.fn(() => Promise.resolve()),
    updateNote: vi.fn(() => Promise.resolve()),
    saveNote: vi.fn(() => Promise.resolve()),
    // getNote / getRawNote return whatever was seeded in mockNoteStore
    getNote: vi.fn((id) => Promise.resolve(mockNoteStore.get(id) ?? null)),
    getRawNote: vi.fn((id) => Promise.resolve(mockNoteStore.get(id) ?? null)),
  };
});

// --- Tests ---

describe("Nextcloud Sync Module", () => {
  let mockServer;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSecureStorage.clear();
    resetNextcloudAuthForTests();
    mockServer = new MockWebDAVServer();
    wireMockServer(fetch, mockServer);

    // Setup authenticated state
    mockSecureStorage.set(
      "nextcloud_credentials",
      JSON.stringify({
        serverUrl: "https://cloud.example.com",
        loginName: "testuser",
        appPassword: "app-password-123",
      }),
    );
  });

  describe("Sync Logic (Incremental & Filtering)", () => {
    it("never uploads this user's sharing fields with a notebook", async () => {
      mockServer.files.set("/NoteBerg/notebooks", { isCollection: true, mtime: new Date() });
      const notebook = {
        id: "nb-owned",
        title: "Mine",
        modified: Date.now(),
        origin: "shared",
        remoteBasePath: "/Shared_NoteBerg/alice_x",
        ownerUid: "alice",
        ownerDisplayName: "Alice",
        sharePermissions: 7,
        shareId: "1",
        normalized: true,
        shareEnded: false,
        strandedNoteIds: ["n1"],
      };

      await syncNotebooks([notebook]);

      const uploaded = JSON.parse(
        mockServer.files.get("/NoteBerg/notebooks/nb-owned/_notebook.json").content,
      );
      expect(uploaded.title).toBe("Mine");
      for (const field of [
        "origin",
        "remoteBasePath",
        "ownerUid",
        "ownerDisplayName",
        "sharePermissions",
        "shareId",
        "normalized",
        "shareEnded",
        "strandedNoteIds",
      ]) {
        expect(uploaded).not.toHaveProperty(field);
      }
    });

    it("should upload a new notebook", async () => {
      // Ensure parent notebooks folder exists
      mockServer.files.set("/NoteBerg/notebooks", { isCollection: true, mtime: new Date() });

      const notebook = { id: "nb1", title: "Test Notebook", modified: Date.now() };

      const result = await syncNotebooks([notebook]);

      expect(result.uploaded).toBe(1);
      expect(mockServer.files.has("/NoteBerg/notebooks/nb1")).toBe(true);
      expect(mockServer.files.has("/NoteBerg/notebooks/nb1/_notebook.json")).toBe(true);

      const remoteContent = JSON.parse(
        mockServer.files.get("/NoteBerg/notebooks/nb1/_notebook.json").content,
      );
      expect(remoteContent.title).toBe("Test Notebook");
      expect(remoteContent.synced).toBe(true);
    });

    it("should only download changed items (Incremental Sync)", async () => {
      // Setup remote
      const note1 = { id: "n1", content: "A", modified: 1000 };
      const note2 = { id: "n2", content: "B", modified: 1000 };

      mockServer.files.set("/NoteBerg/notebooks/nb1/notes/n1.json", {
        content: JSON.stringify(note1),
        etag: "etag-A",
        mtime: new Date(),
      });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes/n2.json", {
        content: JSON.stringify(note2),
        etag: "etag-B",
        mtime: new Date(),
      });

      // Local state
      const localNote1 = { id: "n1", notebookId: "nb1", lastSyncedEtag: "etag-A" }; // Match
      const localNote2 = { id: "n2", notebookId: "nb1", lastSyncedEtag: "old-etag" }; // Mismatch

      const result = await downloadAllData([], [localNote1, localNote2]);

      // Should return both notes (one stub, one downloaded)
      expect(result.notes).toHaveLength(2);

      // n1 should be a stub (no content downloaded)
      const resN1 = result.notes.find((n) => n.id === "n1");
      expect(resN1.content).toBeUndefined();

      // n2 should be downloaded
      const resN2 = result.notes.find((n) => n.id === "n2");
      expect(resN2.content).toBe("B");
    });

    it("should only upload modified items", async () => {
      const nb1 = { id: "nb1", synced: true, lastSyncedEtag: "etag-1" };
      const nb2 = { id: "nb2", synced: false }; // Modified

      // Remote has nb1 with proper folder structure
      mockServer.files.set("/NoteBerg/notebooks/nb1", { isCollection: true, mtime: new Date() });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes", {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set("/NoteBerg/notebooks/nb1/_notebook.json", {
        content: JSON.stringify(nb1),
        etag: "etag-1",
        mtime: new Date(),
      });

      const result = await fullSync([nb1, nb2], []);

      expect(result.uploaded.notebooks.uploaded).toBe(1);
      expect(result.uploaded.notebooks.uploadedIds).toContain("nb2");
      expect(result.uploaded.notebooks.uploadedIds).not.toContain("nb1");
    });

    it("should download note when remote.modified differs from local.modified (not etag oscillation)", async () => {
      const noteId = "n-real-edit";
      const notebookId = "nb1";
      const T1 = 1_700_000_000_000;

      const remoteNote = { id: noteId, notebookId, content: "Edited in NC", modified: T1 + 5000 };

      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes/${noteId}.json`, {
        content: JSON.stringify(remoteNote),
        etag: "etag-E2",
        mtime: new Date(T1 + 5000),
      });

      const localNote = {
        id: noteId,
        notebookId,
        modified: T1,
        synced: true,
        lastSyncedEtag: "etag-E1",
      };
      const result = await fullSync([], [localNote]);

      // Real NC edit: must be queued for download, NOT silently accepted as etag oscillation
      expect(result.downloaded.notes.some((n) => n.id === noteId)).toBe(true);
      expect(result.noteEtagsToUpdate.some((e) => e.id === noteId)).toBe(false);
    });

    it("should accept remote etag without download when remote.modified equals local.modified (etag oscillation)", async () => {
      const noteId = "n-oscillation";
      const notebookId = "nb1";
      const T1 = 1_700_000_000_000;

      // Same modified timestamp as local → etag oscillation, no real content change
      const remoteNote = { id: noteId, notebookId, content: "Same content", modified: T1 };

      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes/${noteId}.json`, {
        content: JSON.stringify(remoteNote),
        etag: "etag-E2", // Different ETag → isModifiedRemotely = true
        mtime: new Date(T1),
      });

      const localNote = {
        id: noteId,
        notebookId,
        modified: T1,
        synced: true,
        lastSyncedEtag: "etag-E1",
      };
      const result = await fullSync([], [localNote]);

      // Oscillation: must NOT trigger a download, ETag accepted silently
      expect(result.downloaded.notes.some((n) => n.id === noteId)).toBe(false);
      expect(result.noteEtagsToUpdate.some((e) => e.id === noteId)).toBe(true);
      expect(result.noteEtagsToUpdate.find((e) => e.id === noteId).etag).toBe("etag-E2");
      // Carries the local modified timestamp so updateNoteEtag can detect mid-sync edits
      expect(result.noteEtagsToUpdate.find((e) => e.id === noteId).modified).toBe(T1);
    });

    it("should merge and upload when remote is a stale fork (remote.version < local.version, local is clean)", async () => {
      // Scenario: native uploaded v8 → v13 (clean, synced=true). NC edited from v8 base → v15
      // (NC didn't see v9-v13). Local is clean but has more strokes than the remote fork.
      // Expected: stale-fork path fires, merged note uploaded, NOT a plain download.
      const noteId = "n-stale-fork";
      const notebookId = "nb1";

      const localStroke = { id: "s-native", x: [10], y: [10] };
      const ncStroke = { id: "s-nc", x: [20], y: [20] };

      const remoteNote = {
        id: noteId,
        notebookId,
        strokes: [ncStroke],
        deletedStrokes: [],
        version: 15,
        modified: 1_700_000_010_000,
      };

      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes/${noteId}.json`, {
        content: JSON.stringify(remoteNote),
        etag: "etag-nc",
        mtime: new Date(1_700_000_010_000),
      });

      // Seed local full note (for getNote / getRawNote calls during merge)
      const localFull = {
        id: noteId,
        notebookId,
        strokes: [localStroke],
        deletedStrokes: [],
        version: 17,
        modified: 1_700_000_020_000,
        synced: true,
        lastSyncedEtag: "etag-native-v13",
      };
      mockNoteStore.set(noteId, localFull);

      const localIndex = { ...localFull };
      const result = await fullSync([], [localIndex]);

      // Must NOT be a plain download
      expect(result.downloaded.notes.some((n) => n.id === noteId)).toBe(false);

      // Must upload the merged result
      expect(result.uploaded.notes.uploaded).toBe(1);

      // saveNote must have been called with both strokes
      expect(saveNote).toHaveBeenCalled();
      const mergedArg = saveNote.mock.calls.find((c) => c[0]?.id === noteId)?.[0];
      expect(mergedArg).toBeDefined();
      expect(mergedArg.strokes.find((s) => s.id === "s-native")).toBeTruthy();
      expect(mergedArg.strokes.find((s) => s.id === "s-nc")).toBeTruthy();

      mockNoteStore.delete(noteId);
    });

    // Regression: one field encrypted with a key this client no longer holds
    // (a purge/restore cycle, a changed master password, a field written by
    // another device) used to throw out of decryptNoteLocally and fail the
    // whole note's upload — every sync, indefinitely. The note could never
    // reach the server again, and the log looked identical to a wrong master
    // password.
    it("uploads a note whose individual field fails to decrypt, minus that field", async () => {
      const { isAppUnlocked, getEncryptionKey } = await import("./masterPassword.js");
      const { decryptObject } = await import("./encryption.js");

      isAppUnlocked.mockReturnValue(true);
      getEncryptionKey.mockReturnValue("test-key");
      // strokes decrypt fine; recordings were written with a key we lost.
      decryptObject.mockImplementation((blob) => {
        if (blob?.data === "bad") return Promise.reject(new Error("OperationError"));
        return Promise.resolve([{ id: "s1", x: [1], y: [1] }]);
      });

      const noteId = "n-partial-decrypt";
      const notebookId = "nb1";

      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes`, {
        isCollection: true,
        mtime: new Date(),
      });

      const localFull = {
        id: noteId,
        notebookId,
        encrypted: true,
        strokes: { data: "good", iv: "iv1" },
        recordings: { data: "bad", iv: "iv2" },
        deletedStrokes: [],
        version: 2,
        modified: 1_700_000_500_000,
        synced: false,
        lastSyncedEtag: null,
      };
      mockNoteStore.set(noteId, localFull);

      const result = await fullSync([], [{ ...localFull }]);

      // The note must reach the server rather than being blocked forever. The
      // server has no copy to recover the recordings from, so they go up empty.
      expect(result.uploaded.notes.uploaded).toBe(1);
      const remote = JSON.parse(
        mockServer.files.get(`/NoteBerg/notebooks/${notebookId}/notes/${noteId}.json`).content,
      );
      expect(remote.strokes.map((s) => s.id)).toEqual(["s1"]);
      expect(remote.recordings).toEqual([]);

      isAppUnlocked.mockReturnValue(false);
      getEncryptionKey.mockReturnValue(null);
      decryptObject.mockReset();
    });

    // A field that fails to decrypt holds no new local edits (saveNote
    // re-encrypts every field it writes with the current key), while the
    // server's copy of it may be intact. Uploading it empty would destroy the
    // only good copy; blocking the upload would lose the new edits. Both must
    // survive: new strokes from here, recordings from the server.
    describe("field that fails to decrypt, server holds a copy", () => {
      const noteId = "n-recover-field";
      const notebookId = "nb1";
      const notePath = `/NoteBerg/notebooks/${notebookId}/notes/${noteId}.json`;
      const serverRecordings = [
        { id: "r-server", fileId: "f-server", name: "Lecture", duration: 60, deleted: false },
      ];

      async function setup() {
        const { isAppUnlocked, getEncryptionKey } = await import("./masterPassword.js");
        const { decryptObject } = await import("./encryption.js");
        isAppUnlocked.mockReturnValue(true);
        getEncryptionKey.mockReturnValue("test-key");
        decryptObject.mockImplementation((blob) => {
          if (blob?.data === "bad") return Promise.reject(new Error("OperationError"));
          return Promise.resolve([{ id: "s-new", x: [1], y: [1] }]);
        });

        for (const folder of [
          `/NoteBerg/notebooks/${notebookId}`,
          `/NoteBerg/notebooks/${notebookId}/notes`,
          `/NoteBerg/notebooks/${notebookId}/notes/${noteId}_media`,
        ]) {
          mockServer.files.set(folder, { isCollection: true, mtime: new Date() });
        }
        mockServer.files.set(
          `/NoteBerg/notebooks/${notebookId}/notes/${noteId}_media/f-server.m4a`,
          { content: "audio-bytes", etag: "etag-audio", mtime: new Date() },
        );
        // Server copy as last synced: unchanged since (same etag as local).
        mockServer.files.set(notePath, {
          content: JSON.stringify({
            id: noteId,
            notebookId,
            strokes: [],
            recordings: serverRecordings,
            version: 1,
            modified: 1_700_000_000_000,
          }),
          etag: "etag-synced",
          mtime: new Date(1_700_000_000_000),
        });

        // Only this device changed: new strokes (current key), recordings
        // still encrypted with a key this client lost.
        const localFull = {
          id: noteId,
          notebookId,
          encrypted: true,
          strokes: { data: "good", iv: "iv1" },
          recordings: { data: "bad", iv: "iv2" },
          deletedStrokes: [],
          version: 2,
          modified: 1_700_000_500_000,
          synced: false,
          lastSyncedEtag: "etag-synced",
        };
        mockNoteStore.set(noteId, localFull);
        return localFull;
      }

      async function teardown() {
        const { isAppUnlocked, getEncryptionKey } = await import("./masterPassword.js");
        const { decryptObject } = await import("./encryption.js");
        isAppUnlocked.mockReturnValue(false);
        getEncryptionKey.mockReturnValue(null);
        decryptObject.mockReset();
        mockNoteStore.delete(noteId);
      }

      it("uploads the new edits and keeps the server's copy of the unreadable field", async () => {
        const localFull = await setup();

        const result = await fullSync([], [{ ...localFull }]);

        expect(result.uploaded.notes.uploaded).toBe(1);
        const remote = JSON.parse(mockServer.files.get(notePath).content);
        expect(remote.strokes.map((s) => s.id)).toEqual(["s-new"]);
        expect(remote.recordings).toEqual(serverRecordings);

        // The local copy heals too, so the next sync decrypts cleanly.
        const healed = saveNote.mock.calls.find((c) => c[0]?.id === noteId)?.[0];
        expect(healed?.recordings).toEqual(serverRecordings);
        expect(healed?.modified).toBe(localFull.modified);

        await teardown();
      });

      it("skips the upload for this sync when the server copy cannot be fetched", async () => {
        const localFull = await setup();
        const before = mockServer.files.get(notePath).content;
        mockServer.failNext({ method: "GET", pathMatch: `${noteId}.json`, status: 503 });

        const result = await fullSync([], [{ ...localFull }]);

        // Neither side loses anything: the server copy is untouched and the
        // note stays unsynced, so the next sync tries again.
        expect(result.uploaded.notes.uploaded).toBe(0);
        expect(mockServer.files.get(notePath).content).toBe(before);
        expect(saveNote.mock.calls.some((c) => c[0]?.id === noteId)).toBe(false);

        await teardown();
      });
    });

    // Regression: the "check media for unchanged notes" pass reads the note
    // with getRawNote, which does NOT decrypt. On a locally-encrypted note
    // `media` and `recordings` therefore arrive as {data, iv} blobs, and every
    // check inside downloadNoteMedia is array-shaped — so the pass returned
    // immediately and downloaded nothing. Encrypted notes never received their
    // media binaries on any device, however many times they synced.
    it("downloads media for an unchanged note that is locally encrypted", async () => {
      const { isAppUnlocked, getEncryptionKey } = await import("./masterPassword.js");
      const { decryptObject } = await import("./encryption.js");

      const noteId = "n-encrypted-media";
      const notebookId = "nb1";
      const fileId = "rec-file-1";

      isAppUnlocked.mockReturnValue(true);
      getEncryptionKey.mockReturnValue("test-key");
      // The stored recordings blob decrypts to the real array with its fileId.
      decryptObject.mockImplementation((blob) => {
        if (blob?.data === "recordings-blob") {
          return Promise.resolve([
            { id: "r1", fileId, name: "Recording", duration: 5, deleted: false },
          ]);
        }
        return Promise.resolve([]);
      });

      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes/${noteId}_media`, {
        isCollection: true,
        mtime: new Date(),
      });
      // The recording binary exists on the server.
      mockServer.files.set(
        `/NoteBerg/notebooks/${notebookId}/notes/${noteId}_media/${fileId}.m4a`,
        { content: "audio-bytes", etag: "etag-audio", mtime: new Date() },
      );

      const etag = "etag-in-sync";
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes/${noteId}.json`, {
        content: JSON.stringify({ id: noteId, notebookId, strokes: [], version: 1 }),
        etag,
        mtime: new Date(),
      });

      // Local is in sync (same etag) → takes the "unchanged, check media" path,
      // and is locally encrypted so its recordings are an opaque blob.
      const localNote = {
        id: noteId,
        notebookId,
        encrypted: true,
        recordings: { data: "recordings-blob", iv: "iv1" },
        strokes: [],
        version: 1,
        modified: 1_700_000_000_000,
        synced: true,
        lastSyncedEtag: etag,
      };
      mockNoteStore.set(noteId, localNote);

      const storage = await import("./storage.js");
      storage.saveFile.mockClear();

      await fullSync([], [{ ...localNote }]);

      // The binary must have been fetched and stored under its fileId.
      const savedIds = storage.saveFile.mock.calls.map((c) => c[1]);
      expect(savedIds).toContain(fileId);

      isAppUnlocked.mockReturnValue(false);
      getEncryptionKey.mockReturnValue(null);
      decryptObject.mockReset();
    });

    // Regression: attemptMerge refuses encrypted notes (it must be safe to call
    // from the Web Worker, which holds no key), and both callers fell back to
    // "local wins, remote's edits are lost". For a note edited on two devices
    // that silently discarded one side's recordings on every sync — no
    // conflict raised, nothing in the log. fullSync runs on the main thread
    // where the key IS available, so the note can be decrypted and merged.
    it("merges recordings from both sides of an encrypted note instead of discarding the remote's", async () => {
      const { isAppUnlocked, getEncryptionKey } = await import("./masterPassword.js");
      const { decryptObject } = await import("./encryption.js");

      const noteId = "n-encrypted-merge";
      const notebookId = "nb1";

      isAppUnlocked.mockReturnValue(true);
      getEncryptionKey.mockReturnValue("test-key");
      decryptObject.mockImplementation((blob) => {
        if (blob?.data === "local-recordings") {
          return Promise.resolve([
            { id: "r-windows", fileId: "f-windows", name: "From Windows", deleted: false },
          ]);
        }
        if (blob?.data === "local-strokes") return Promise.resolve([]);
        return Promise.resolve([]);
      });

      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes`, {
        isCollection: true,
        mtime: new Date(),
      });

      // The other device added its own recording and uploaded.
      const remoteNote = {
        id: noteId,
        notebookId,
        strokes: [],
        deletedStrokes: [],
        recordings: [
          { id: "r-android", fileId: "f-android", name: "From Android", deleted: false },
        ],
        version: 5,
        modified: 1_700_000_050_000,
      };
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes/${noteId}.json`, {
        content: JSON.stringify(remoteNote),
        etag: "etag-remote",
        mtime: new Date(1_700_000_050_000),
      });

      // Local is encrypted, dirty, and has a different recording.
      const localFull = {
        id: noteId,
        notebookId,
        encrypted: true,
        strokes: { data: "local-strokes", iv: "iv0" },
        recordings: { data: "local-recordings", iv: "iv1" },
        deletedStrokes: [],
        version: 6,
        modified: 1_700_000_060_000,
        synced: false,
        lastSyncedEtag: "etag-old",
      };
      mockNoteStore.set(noteId, localFull);

      const result = await fullSync([], [{ ...localFull }]);

      // Both recordings must survive: the whole point is that neither device's
      // additions are silently dropped.
      const uploaded = result.notesToUpload?.find((n) => n.id === noteId);
      expect(uploaded).toBeDefined();
      const ids = (uploaded.recordings || []).map((r) => r.id).sort();
      expect(ids).toEqual(["r-android", "r-windows"]);

      isAppUnlocked.mockReturnValue(false);
      getEncryptionKey.mockReturnValue(null);
      decryptObject.mockReset();
    });

    it("should upload an existing notebook modified locally when remote is unchanged", async () => {
      // Scenario: notebook was previously synced (has lastSyncedEtag), user edits title/description.
      // Remote file has not changed — etag still matches lastSyncedEtag.
      // Expected: notebook is queued for upload.
      const nb = {
        id: "nb-edit",
        title: "Updated Title",
        synced: false,
        lastSyncedEtag: "etag-original",
      };

      // Remote folder structure exists with matching etag (nothing changed remotely)
      mockServer.files.set("/NoteBerg/notebooks/nb-edit", {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set("/NoteBerg/notebooks/nb-edit/notes", {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set("/NoteBerg/notebooks/nb-edit/_notebook.json", {
        content: JSON.stringify({ id: "nb-edit", title: "Old Title", synced: true }),
        etag: "etag-original", // Matches local lastSyncedEtag — no remote change
        mtime: new Date(),
      });

      const result = await fullSync([nb], []);

      expect(result.uploaded.notebooks.uploaded).toBe(1);
      expect(result.uploaded.notebooks.uploadedIds).toContain("nb-edit");

      // Verify the uploaded content has the new title
      const uploaded = mockServer.files.get("/NoteBerg/notebooks/nb-edit/_notebook.json");
      const uploadedContent = JSON.parse(uploaded.content);
      expect(uploadedContent.title).toBe("Updated Title");
    });
  });

  describe("Edge Cases & Features", () => {
    it("should sync quick notes (no notebook)", async () => {
      const note = { id: "qn1", notebookId: null, title: "Quick", modified: Date.now() };

      await fullSync([], [note]);

      expect(mockServer.files.has("/NoteBerg/quickNotes/qn1.json")).toBe(true);
    });

    it("should handle concurrent notebook and note purge", async () => {
      // If notebook is purged, notes inside it shouldn't trigger individual delete requests
      // because the parent folder deletion handles it.

      const nb = { id: "nb-purge", purged: true };
      const note = { id: "n-purge", notebookId: "nb-purge", purged: true };

      // Setup remote
      mockServer.files.set("/NoteBerg/notebooks/nb-purge", {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set("/NoteBerg/notebooks/nb-purge/notes/n-purge.json", {
        content: "{}",
        mtime: new Date(),
      });

      const result = await fullSync([nb], [note]);

      // Note should NOT be processed individually in syncNotes because fullSync filters it out
      const noteInUploadList = result.notesToUpload.find((n) => n.id === "n-purge");
      expect(noteInUploadList).toBeUndefined();

      // Verify remote deletion happened via notebook purge
      expect(mockServer.files.has("/NoteBerg/notebooks/nb-purge")).toBe(false);
    });

    it("should fail the upload on 412 instead of force-overwriting remote changes", async () => {
      // Remote changed after our PROPFIND (concurrent edit from another device).
      // The upload must FAIL (note stays synced=false, next cycle merges) — the
      // old behavior force-overwrote and silently lost the remote edit.
      const note = {
        id: "n-412",
        notebookId: "nb1",
        title: "Local",
        content: "Local edit",
        lastSyncedEtag: "stale-etag",
        synced: false,
        modified: 1000,
      };

      mockServer.files.set("/NoteBerg/notebooks/nb1", { isCollection: true, mtime: new Date() });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes", {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes/n-412.json", {
        content: JSON.stringify({ id: "n-412", content: "Concurrent remote edit" }),
        etag: "current-etag",
        mtime: new Date(),
      });

      const result = await syncNotes([note]);

      expect(result.uploaded).toBe(0);
      expect(result.failed).toBe(1);
      expect(result.errors[0].id).toBe("n-412");

      // Remote content must be preserved, not overwritten
      const file = mockServer.files.get("/NoteBerg/notebooks/nb1/notes/n-412.json");
      expect(JSON.parse(file.content).content).toBe("Concurrent remote edit");
    });

    it("stamps the uploader on the note and reports the uploaded text as the next baseline", async () => {
      mockServer.files.set("/NoteBerg/notebooks/nb1", { isCollection: true, mtime: new Date() });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes", {
        isCollection: true,
        mtime: new Date(),
      });
      const note = {
        id: "n-author",
        notebookId: "nb1",
        content: "<p>hello</p>",
        modified: 1000,
        synced: false,
        lastSyncedEtag: null,
      };

      const result = await syncNotes([note]);

      expect(result.uploaded).toBe(1);
      const uploaded = JSON.parse(
        mockServer.files.get("/NoteBerg/notebooks/nb1/notes/n-author.json").content,
      );
      expect(uploaded.lastModifiedBy).toBe("testuser");
      expect(result.metadata["n-author"].baseContent).toBe("<p>hello</p>");
      // The baseline is local bookkeeping: it must never be part of the uploaded file
      expect(JSON.stringify(uploaded)).not.toContain("baseContent");
    });

    it("should recover from a 412 on the next sync cycle without losing either side's changes", async () => {
      // Full lifecycle of the un-stick path that replaced the 412 force-overwrite:
      // Cycle 1: local uploads with If-Match, but another device wrote between our
      //          PROPFIND and PUT → 412 → upload fails, note stays synced=false.
      // Cycle 2: etag mismatch is detected up front → merge → upload with the fresh
      //          etag succeeds. Both devices' strokes survive on the server.
      const noteId = "n-412-recover";
      const notePath = `/NoteBerg/notebooks/nb1/notes/${noteId}.json`;
      const localStroke = { id: "s-local", x: [1], y: [1] };
      const remoteStroke = { id: "s-other-device", x: [2], y: [2] };

      mockServer.files.set("/NoteBerg/notebooks/nb1", { isCollection: true, mtime: new Date() });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes", {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(notePath, {
        content: JSON.stringify({
          id: noteId,
          notebookId: "nb1",
          strokes: [],
          deletedStrokes: [],
          version: 1,
          modified: 1000,
        }),
        etag: "etag-v1",
        mtime: new Date(1000),
      });

      // Local: edited (synced=false), base etag still matches the server → cycle 1
      // takes the plain-upload path with If-Match: etag-v1.
      const localNote = {
        id: noteId,
        notebookId: "nb1",
        strokes: [localStroke],
        deletedStrokes: [],
        version: 2,
        modified: 2000,
        synced: false,
        lastSyncedEtag: "etag-v1",
      };

      // Inject the race: just before our PUT lands, another device updates the note.
      const originalFetch = fetch.getMockImplementation();
      let injected = false;
      fetch.mockImplementation(async (url, options) => {
        if (!injected && url.includes(`${noteId}.json`) && options?.method === "PUT") {
          injected = true;
          mockServer.files.set(notePath, {
            content: JSON.stringify({
              id: noteId,
              notebookId: "nb1",
              strokes: [remoteStroke],
              deletedStrokes: [],
              version: 2,
              modified: 1500,
            }),
            etag: "etag-v2",
            mtime: new Date(1500),
          });
        }
        return originalFetch(url, options);
      });

      // Cycle 1: upload must FAIL (not force-overwrite the other device's stroke)
      const result1 = await fullSync([], [{ ...localNote }]);
      expect(injected).toBe(true);
      expect(result1.uploaded.notes.uploaded).toBe(0);
      expect(result1.uploaded.notes.failed).toBe(1);
      const afterCycle1 = JSON.parse(mockServer.files.get(notePath).content);
      expect(afterCycle1.strokes.find((s) => s.id === "s-other-device")).toBeTruthy();

      // Cycle 2: note is still synced=false with the stale base etag — the etag
      // mismatch routes it through the merge path, which uploads with the fresh etag.
      const result2 = await fullSync([], [{ ...localNote }]);
      expect(result2.uploaded.notes.uploaded).toBe(1);
      expect(result2.conflicts.notes).toHaveLength(0);

      // Both sides' strokes must be on the server now
      const afterCycle2 = JSON.parse(mockServer.files.get(notePath).content);
      expect(afterCycle2.strokes.find((s) => s.id === "s-local")).toBeTruthy();
      expect(afterCycle2.strokes.find((s) => s.id === "s-other-device")).toBeTruthy();

      fetch.mockImplementation(originalFetch);
    });

    it("should self-heal if synced: true but missing on server", async () => {
      const note = { id: "n-heal", notebookId: "nb1", synced: true, content: "Heal Me" };

      // The notebook folder chain exists (the notebook was synced previously);
      // only the note JSON is missing on the server — that's the self-heal case.
      mockServer.files.set("/NoteBerg/notebooks/nb1", { isCollection: true, mtime: new Date() });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes", {
        isCollection: true,
        mtime: new Date(),
      });

      const result = await fullSync([], [note]);

      expect(result.uploaded.notes.uploaded).toBe(1);
      expect(mockServer.files.has("/NoteBerg/notebooks/nb1/notes/n-heal.json")).toBe(true);
    });
  });

  describe("a remote folder that is gone", () => {
    // Deleting the folder on the server (a reset, or wiping test data) leaves no
    // tombstones. Without a tombstone nothing may be deleted on this device: all of
    // it is uploaded again instead.
    it("deletes nothing locally and uploads everything again when the whole folder was deleted", async () => {
      for (const path of [...mockServer.files.keys()]) {
        if (path.startsWith("/NoteBerg")) mockServer.files.delete(path);
      }
      const notebook = {
        id: "nb-kept",
        title: "Kept",
        synced: true,
        lastSyncedEtag: "etag-nb-old",
        modified: 1000,
      };
      const notes = [
        {
          id: "n-in-nb",
          notebookId: "nb-kept",
          synced: true,
          lastSyncedEtag: "etag-1",
          modified: 1,
        },
        { id: "n-quick", notebookId: null, synced: true, lastSyncedEtag: "etag-2", modified: 2 },
        {
          id: "n-trashed",
          notebookId: "nb-kept",
          deleted: true,
          synced: true,
          lastSyncedEtag: "etag-3",
          modified: 3,
        },
      ];

      const result = await fullSync([notebook], notes);

      expect(result.notebooksToDelete).toEqual([]);
      expect(result.notesToDelete).toEqual([]);
      expect(mockServer.files.has("/NoteBerg/notebooks/nb-kept/_notebook.json")).toBe(true);
      expect(mockServer.files.has("/NoteBerg/notebooks/nb-kept/notes/n-in-nb.json")).toBe(true);
      expect(mockServer.files.has("/NoteBerg/quickNotes/n-quick.json")).toBe(true);
      expect(mockServer.files.has("/NoteBerg/notebooks/nb-kept/notes/n-trashed.json")).toBe(true);
    });

    it("deletes nothing locally when only the notes are gone and the tombstones do not name them", async () => {
      mockServer.files.set("/NoteBerg/notebooks/nb1", { isCollection: true, mtime: new Date() });
      mockServer.files.set("/NoteBerg/notebooks/nb1/notes", {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set("/NoteBerg/notebooks/nb1/_tombstones.json", {
        isCollection: false,
        content: JSON.stringify({ notes: [{ id: "someone-else", deletedAt: 5 }] }),
        mtime: new Date(),
      });

      const result = await fullSync(
        [],
        [{ id: "n-gone", notebookId: "nb1", synced: true, lastSyncedEtag: "e", modified: 1 }],
      );

      expect(result.notesToDelete).toEqual([]);
      expect(mockServer.files.has("/NoteBerg/notebooks/nb1/notes/n-gone.json")).toBe(true);
    });
  });

  describe("the folder check before a sync (verifyFolder)", () => {
    it("is asked first, and when it fails nothing is listed, uploaded or deleted", async () => {
      const provider = getProvider();
      const changed = Object.assign(new Error("The sync folder was reset."), {
        code: "folder_changed",
      });
      provider.verifyFolder = vi.fn(async () => {
        throw changed;
      });
      mockServer.requests.length = 0;
      try {
        await expect(
          fullSync(
            [{ id: "nb-x", title: "X", synced: true, lastSyncedEtag: "e", modified: 1 }],
            [{ id: "n-x", notebookId: "nb-x", synced: false, modified: 1 }],
          ),
        ).rejects.toBe(changed);
        expect(provider.verifyFolder).toHaveBeenCalledTimes(1);
        expect(mockServer.requests).toEqual([]);
      } finally {
        delete provider.verifyFolder;
      }
    });

    it("lets the sync run when the folder is in order", async () => {
      const provider = getProvider();
      provider.verifyFolder = vi.fn(async () => {});
      try {
        await fullSync([], [{ id: "n-ok", notebookId: null, synced: false, modified: 1 }]);
        expect(provider.verifyFolder).toHaveBeenCalledTimes(1);
        expect(mockServer.files.has("/NoteBerg/quickNotes/n-ok.json")).toBe(true);
      } finally {
        delete provider.verifyFolder;
      }
    });
  });

  describe("Purge Logic", () => {
    it("should correctly handle notebook purging", async () => {
      const notebookId = "nb-purge-test";

      // Setup remote state
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/_notebook.json`, {
        isCollection: false,
        content: "{}",
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes`, {
        isCollection: true,
        mtime: new Date(),
      });
      mockServer.files.set(`/NoteBerg/notebooks/${notebookId}/notes/note1.json`, {
        isCollection: false,
        content: "{}",
        mtime: new Date(),
      });

      // Local state: Purged notebook
      const localNotebook = {
        id: notebookId,
        title: "Purged Notebook",
        purged: true,
        deleted: true,
        synced: false,
      };

      await fullSync([localNotebook], []);

      // Verify remote deletion
      expect(mockServer.files.has(`/NoteBerg/notebooks/${notebookId}`)).toBe(false);

      // Verify tombstone update
      expect(mockServer.files.has("/NoteBerg/notebooks/_tombstones.json")).toBe(true);
      const tombstone = JSON.parse(
        mockServer.files.get("/NoteBerg/notebooks/_tombstones.json").content,
      );
      expect(tombstone.notebooks.some((n) => n.id === notebookId)).toBe(true);
      // Verify deletedAt is present
      expect(tombstone.notebooks.find((n) => n.id === notebookId).deletedAt).toBeTruthy();
    });

    it("should not re-upload purged notebook if another client syncs", async () => {
      const notebookId = "nb-zombie";

      // Remote state: Tombstone exists, Folder gone
      const tombstone = {
        notebooks: [{ id: notebookId, deletedAt: new Date().toISOString() }],
        notes: [],
      };
      mockServer.files.set("/NoteBerg/notebooks/_tombstones.json", {
        isCollection: false,
        content: JSON.stringify(tombstone),
        etag: "tomb-etag",
      });

      // Local state: In recycle bin (modified locally because deleted=true)
      const localNotebook = {
        id: notebookId,
        title: "Zombie Notebook",
        deleted: true,
        purged: false,
        synced: false, // "Modified" locally
        lastSyncedEtag: "old-etag",
      };

      const result = await fullSync([localNotebook], []);

      // Should NOT upload
      expect(result.notebooksToUpload).toHaveLength(0);

      // Should instruct to delete locally
      expect(result.notebooksToDelete).toContain(notebookId);
    });
  });
});
