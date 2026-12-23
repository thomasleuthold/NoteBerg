/**
 * Nextcloud Sync Module
 * Uses Nextcloud Login Flow v2 and WebDAV for syncing
 * Uses Tauri's HTTP client for native requests (no CORS issues!)
 *
 * Storage Version 2: Hierarchical folder structure
 */

import { decryptObject } from "./encryption.js";
import { getEncryptionKey, isAppUnlocked } from "./masterPassword.js";
import { extFromMime, mimeFromExt } from "./mime.js";
import { attemptMerge } from "./noteMerge.js";
import { noteForUpload } from "./noteUpload.js";
import { stripLocalFields } from "./sharing/notebookShareFields.js";
import { canEdit } from "./sharing/sharePermissions.js";
import {
  checkFileExists,
  clearNoteMoveFlag,
  getFile,
  getFileInfo,
  getNoteBase,
  getRawNote,
  isUnreadableFileError,
  permanentlyDeleteNote,
  permanentlyDeleteNotebook,
  permanentlyDeleteNotesInNotebook,
  saveFile,
  saveNote,
} from "./storage.js";
import {
  getAllRequiredFolders,
  getGlobalNotebookTombstonePath,
  getLegacyNotebookPath,
  getLegacyNotePath,
  getNotebookFolder,
  getNotebookNotesFolder,
  getNotebookPath,
  getNotebookTombstonePath,
  getNoteMediaFolder,
  getNotePath,
  getQuickNotesTombstonePath,
  isSafeId,
  isShareEnded,
  parseNotebookRelativePath,
  parsePath,
  ROOT_FOLDER,
  STORAGE_VERSION,
} from "./storagePaths.js";
import { isAuthenticated as isNextcloudAuthenticated } from "./sync_providers/nextcloud/nextcloudAuth.js";
import { createDavOps } from "./sync_providers/nextcloud/nextcloudProvider.js";
import { getProvider } from "./sync_providers/registry.js";
import { SharedRootMissingError } from "./sync_providers/SyncProvider.js";
import { runInBatches } from "./sync_providers/utils.js";
import { finishSyncPhase, startSyncPhase, tickSyncProgress } from "./syncProgress.js";
import {
  addNotebookTombstone,
  addNoteTombstone,
  cleanupOldTombstones,
  createEmptyTombstone,
} from "./tombstones.js";

// Nextcloud account handling lives in sync_providers/nextcloud/nextcloudAuth.js;
// these are re-exported so that callers of this module are unchanged.
export {
  clearCredentials,
  dropCredentialsCache,
  getCurrentUserIdentity,
  getStoredCredentials,
  migrateCredentials,
  startLoginFlow,
  testConnection,
} from "./sync_providers/nextcloud/nextcloudAuth.js";

// The merge itself lives in noteMerge.js so the Nextcloud app build can use it too
export { attemptMerge, createDavOps, SharedRootMissingError };

/** Account identifier of the active (or pinned) sync provider, or null when unavailable. */
export async function getCurrentUserId(provider = getProvider()) {
  return typeof provider?.getUserId === "function" ? provider.getUserId() : null;
}

/** Whether the provider in use is signed in (what sync, the footer and auto-sync ask). */
export function isAuthenticated(provider = getProvider()) {
  return provider.isAuthenticated();
}

async function requireAuthenticated(provider) {
  if (!(await isAuthenticated(provider))) {
    throw new Error("Not authenticated");
  }
}

/** Sign the provider in use out and forget its login on this device. */
export async function disconnectSync() {
  const provider = getProvider();
  if (typeof provider.disconnect !== "function") {
    throw new Error(`The sync provider ${provider.id} cannot be disconnected`);
  }
  await provider.disconnect();
}

/** Whether a Nextcloud account is connected, whichever provider is in use (the Nextcloud settings ask). */
export { isNextcloudAuthenticated };

// Ceiling on the total bytes of media downloads held in memory at once.
//
// runInBatches gives every download stage a concurrency of 5, which is right for
// the common case (many small note JSONs) but unbounded in BYTES: five notes
// that each embed a 1000-page PDF would materialize five full files at the same
// time and OOM-kill the WebView renderer on a low-end Android tablet — the app
// simply vanishes mid-sync, with no JS error to catch.
//
// The budget bounds concurrent bytes rather than concurrent requests, so small
// files stay fully parallel and only genuinely large ones serialize.
const MAX_INFLIGHT_MEDIA_BYTES = 64 * 1024 * 1024;

let _inflightMediaBytes = 0;
const _mediaBudgetWaiters = [];

/**
 * Reserve `bytes` of the in-flight media budget, waiting until it fits.
 *
 * A request larger than the whole budget is admitted alone (once the pipe is
 * otherwise empty) rather than deadlocking forever waiting for space that can
 * never exist.
 * @returns {Promise<() => void>} release function — must be called in a finally.
 */
async function acquireMediaBudget(bytes) {
  const cost = Math.max(0, bytes || 0);
  const fits = () =>
    _inflightMediaBytes === 0 || _inflightMediaBytes + cost <= MAX_INFLIGHT_MEDIA_BYTES;

  while (!fits()) {
    await new Promise((resolve) => _mediaBudgetWaiters.push(resolve));
  }

  _inflightMediaBytes += cost;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    _inflightMediaBytes -= cost;
    // Wake every waiter and let each re-test: the freed space may admit several
    // small requests but not one large one, and only the waiters know their size.
    while (_mediaBudgetWaiters.length > 0) _mediaBudgetWaiters.shift()();
  };
}

/**
 * Decrypt a locally-encrypted note into plain objects.
 * If the note is not locally encrypted, returns the note unchanged.
 *
 * A field that cannot be decrypted comes back as its empty value. Callers that
 * write the result to the server must use decryptNoteFields() instead, which
 * names those fields, so the server's copy of them is not overwritten with
 * nothing (see fillUndecryptableFieldsFromServer).
 * @param {Object} note - Note object (may be locally encrypted)
 * @returns {Promise<Object>} - Note with all content fields decrypted
 */
async function decryptNoteLocally(note) {
  return (await decryptNoteFields(note)).note;
}

/**
 * decryptNoteLocally(), also reporting which fields could not be decrypted.
 * @param {Object} note - Note object (may be locally encrypted)
 * @returns {Promise<{note: Object, failed: string[]}>}
 */
async function decryptNoteFields(note) {
  if (!note.encrypted) return { note, failed: [] };

  if (!isAppUnlocked()) {
    throw new Error("Cannot upload encrypted note - app is locked");
  }

  const key = getEncryptionKey();
  const isBlob = (v) =>
    v && typeof v === "object" && typeof v.data === "string" && typeof v.iv === "string";

  // Decrypt each field independently, and never let one bad field take the note
  // with it.
  //
  // A single blob encrypted with a key this client no longer holds — a purge and
  // restore cycle, a changed master password — used to throw straight out of
  // this function. The caller then failed the whole note's upload, every sync,
  // forever: the note could never reach the server again and the failure looked
  // identical to a wrong master password.
  //
  // Such a field holds nothing edited since the key changed: saveNote
  // re-encrypts every field it writes with the current key, so the user's new
  // edits are always in fields that do decrypt. Reporting the failed fields lets
  // the upload path keep both — the new edits from here, the unreadable fields
  // from the server's copy — instead of choosing which one to lose.
  const failed = [];
  const decryptField = async (value, fallback) => {
    if (!isBlob(value)) return value;
    try {
      return await decryptObject(value, key);
    } catch (_e) {
      failed.push(fallback.name);
      return fallback.value;
    }
  };

  const result = {
    ...note,
    content: await decryptField(note.content, { name: "content", value: "" }),
    strokes: await decryptField(note.strokes, { name: "strokes", value: [] }),
    media: await decryptField(note.media, { name: "media", value: [] }),
    recordings: isBlob(note.recordings)
      ? await decryptField(note.recordings, { name: "recordings", value: [] })
      : (note.recordings ?? []),
    tasks: isBlob(note.tasks)
      ? await decryptField(note.tasks, { name: "tasks", value: [] })
      : note.tasks || [],
    deletedTasks: isBlob(note.deletedTasks)
      ? await decryptField(note.deletedTasks, { name: "deletedTasks", value: [] })
      : note.deletedTasks || [],
    recognition: await decryptField(note.recognition, { name: "recognition", value: null }),
    encrypted: undefined,
  };

  if (failed.length > 0) {
    // Warning, not debug: the local copy of these fields is lost, and the user
    // should be able to see it in the log without changing settings.
    console.warn(
      `[Sync] Note ${note.id}: could not decrypt ${failed.join(", ")} (wrong key or corrupted).`,
    );
  }

  return { note: result, failed };
}

const isLocallyEncryptedBlob = (v) =>
  v && typeof v === "object" && typeof v.data === "string" && typeof v.iv === "string";

/**
 * Take the fields this client could not decrypt from another copy of the note.
 * A field the source lacks, or holds only as an encrypted blob, stays empty.
 * @param {Object} note - Plain note from decryptNoteFields()
 * @param {string[]} failed - Field names from decryptNoteFields()
 * @param {Object} source - Plain note to take them from (the server's copy)
 * @returns {Object}
 */
function takeFieldsFrom(note, failed, source) {
  const filled = { ...note };
  for (const field of failed) {
    const value = source?.[field];
    if (value !== undefined && !isLocallyEncryptedBlob(value)) filled[field] = value;
  }
  return filled;
}

/**
 * Before an upload, fill the fields that could not be decrypted locally from
 * the server's copy of the note, so the upload carries this device's new edits
 * without overwriting the server's intact copy of those fields with nothing.
 *
 * Costs one extra GET, and only on this rare path: in the usual case (only
 * this device changed) fullSync holds just a stub of the remote note.
 *
 * @param {Object} note - Plain note from decryptNoteFields()
 * @param {string[]} failed - Field names from decryptNoteFields()
 * @param {string} path - The note's remote path
 * @returns {Promise<Object|null>} The note with those fields taken from the
 *   server; unchanged (fields empty) when the server has no usable copy, so
 *   there is nothing to keep; or null when the server copy could not be
 *   fetched — the caller skips the upload this cycle and retries next sync,
 *   rather than blank fields the server may still hold.
 */
async function fillUndecryptableFieldsFromServer(note, failed, path, provider = getProvider()) {
  let content;
  try {
    ({ content } = await downloadFile(path, false, provider));
  } catch (e) {
    console.warn(
      `[Sync] Note ${note.id}: could not fetch the server copy to recover ${failed.join(", ")} — skipping this upload, will retry:`,
      e,
    );
    return null;
  }

  if (!content) {
    console.warn(
      `[Sync] Note ${note.id}: no server copy to recover ${failed.join(", ")} from — uploading without them.`,
    );
    return note;
  }

  let remote;
  try {
    remote = await decryptNoteFromNextcloud(JSON.parse(content));
  } catch (_e) {
    console.warn(
      `[Sync] Note ${note.id}: server copy is unreadable, cannot recover ${failed.join(", ")} — uploading without them.`,
    );
    return note;
  }

  console.warn(`[Sync] Note ${note.id}: recovered ${failed.join(", ")} from the server copy.`);
  return takeFieldsFrom(note, failed, remote);
}

/**
 * Decrypt note data from Nextcloud and prepare it for local storage
 * @param {Object} note - Note object (possibly encrypted for Nextcloud)
 * @returns {Promise<Object>} - Note prepared for local storage (encrypted if local encryption enabled)
 */
async function decryptNoteFromNextcloud(note) {
  let decryptedNote = note;

  // Step 1: If the note has local encryption from another client (encrypted: true),
  // decrypt it now so saveNote can re-encrypt it with this client's local key.
  // This handles the case where a note was saved encrypted by another client and
  // uploaded to Nextcloud without Nextcloud-level encryption.
  if (decryptedNote.encrypted) {
    try {
      decryptedNote = await decryptNoteLocally(decryptedNote);
    } catch (err) {
      console.error(
        `[NextcloudSync] Could not decrypt locally-encrypted note ${decryptedNote.id} — wrong key or corrupted:`,
        err,
      );
      // Leave as-is; saveNote will store it with encrypted:true and it will fail on read.
      // This is better than silently discarding the note.
    }
  }

  // Step 3: Sanitize any stray locally-encrypted blobs that survived the upload path.
  // This can happen when recordings/media were encrypted by another client's local key
  // and uploaded without being decrypted first (e.g. the Android local-encryption bug).
  // The `encrypted` flag is absent from the Nextcloud JSON, so step 2 never fires.
  // We attempt to decrypt with our own key and fall back to [] on failure (wrong key).
  const isEncryptedBlob = (v) =>
    v && typeof v === "object" && typeof v.data === "string" && typeof v.iv === "string";

  if (isEncryptedBlob(decryptedNote.recordings) || isEncryptedBlob(decryptedNote.media)) {
    if (isAppUnlocked()) {
      const key = getEncryptionKey();

      if (isEncryptedBlob(decryptedNote.recordings)) {
        try {
          const dec = await decryptObject(decryptedNote.recordings, key);
          decryptedNote = { ...decryptedNote, recordings: Array.isArray(dec) ? dec : [] };
        } catch (_e) {
          // Wrong key (from another device) — drop the recordings rather than breaking the note
          console.warn(
            `[NextcloudSync] Could not decrypt recordings blob for note ${decryptedNote.id} — dropping recordings`,
          );
          decryptedNote = { ...decryptedNote, recordings: [] };
        }
      }

      if (isEncryptedBlob(decryptedNote.media)) {
        try {
          const dec = await decryptObject(decryptedNote.media, key);
          decryptedNote = { ...decryptedNote, media: Array.isArray(dec) ? dec : [] };
        } catch (_e) {
          console.warn(
            `[NextcloudSync] Could not decrypt media blob for note ${decryptedNote.id} — dropping media`,
          );
          decryptedNote = { ...decryptedNote, media: [] };
        }
      }
    }
  }

  // Return plain text note (storage.js will handle local encryption on save)
  return decryptedNote;
}

// ─── Server access ────────────────────────────────────────────────────────────
// Everything below talks to the server through a SyncProvider (see sync_providers/).
// Call sites pin `provider = getProvider()` at entry so a provider switch mid-pass
// cannot split one pass across two servers.

function createFolder(path, provider = getProvider()) {
  return provider.mkdir(path);
}

/**
 * @param {string|null} etag - If set, sent as If-Match so a concurrent remote
 *   change fails the upload (412) instead of being overwritten.
 * @param {boolean} options.requireAbsent - the upload fails (412) if the file already exists
 */
function uploadFile(
  path,
  content,
  mtime = null,
  etag = null,
  { requireAbsent = false, provider = getProvider() } = {},
) {
  return provider.write(path, content, { mtime, ifMatch: etag, requireAbsent });
}

/** The engine owns the in-flight media byte budget; a binary read reserves from it. */
function downloadFile(path, asBinary = false, provider = getProvider()) {
  return provider.read(path, { binary: asBinary, reserve: acquireMediaBudget });
}

// ─── What one sync pass may do (DESIGN §5.4, §5.5) ────────────────────────────
// The own tree is the user's. A notebook shared with this user is the sharer's
// folder: it exists by definition, and the share grants at most READ, UPDATE and
// CREATE, never DELETE. Every difference between the two kinds of pass is stated
// here once; the engine asks these rules rather than "is this a share?".

/**
 * @typedef {object} PassRules
 * @property {boolean} repairTree - create missing folders, re-upload a missing
 *   notebook file, heal legacy media. Never in a share: its folders are the
 *   sharer's, and the sharer's client repairs its own tree.
 * @property {boolean} deleteRemote - purge notes and notebooks, move notes away
 *   (deletes the old file, writes a tombstone), clean up orphaned media. All need
 *   DELETE, which a share never grants.
 * @property {boolean} upload - send local changes at all. Not with a read-only
 *   share: local changes are stranded instead, and the remote copy is not
 *   applied over them.
 * @property {boolean} resurrectPurged - a note purged remotely but edited locally
 *   is uploaded again. In a share the owner's purge wins and the edit is stranded.
 */

/** @type {PassRules} The user's own tree: everything is allowed. */
const OWN_TREE_RULES = Object.freeze({
  repairTree: true,
  deleteRemote: true,
  upload: true,
  resurrectPurged: true,
});

/**
 * @param {{canEdit: boolean}|null} shared - the notebook shared with this user, or null for the own tree
 * @returns {PassRules}
 */
function passRules(shared) {
  if (!shared) return OWN_TREE_RULES;
  return Object.freeze({
    repairTree: false,
    deleteRemote: false,
    upload: Boolean(shared.canEdit),
    resurrectPurged: false,
  });
}

/**
 * Sync media files for a note (Upload)
 * Ensures all binary files referenced in the note are uploaded to Nextcloud
 * Uses parallel uploads for efficiency
 * @param {Object} note
 * @param {{rules?: PassRules}} [options]
 */
async function syncNoteMedia(note, { rules = OWN_TREE_RULES, provider = getProvider() } = {}) {
  // When the note is locally encrypted, media is stored as an encrypted blob —
  // media files were already uploaded when the note was last synced unencrypted,
  // and the encrypted payload references them by fileId inside the blob.
  if (note.media !== undefined && !Array.isArray(note.media)) return true;
  const hasRecordings = Array.isArray(note.recordings) && note.recordings.length > 0;
  if ((!note.media || note.media.length === 0) && !note.pdfSource && !hasRecordings) return true;

  const mediaFolder = getNoteMediaFolder(note.id, note.notebookId);

  // Ensure the full folder chain exists. createFolder(mediaFolder) gets a
  // 409 Conflict if any parent is missing, so we create parents first.
  // createFolder handles 405 (already exists) so these calls are always safe.
  // A shared notebook's folders belong to its owner and already exist: creating
  // them from here would mean writing outside what the share granted.
  if (rules.repairTree) {
    if (note.notebookId) {
      await createFolder(getNotebookFolder(note.notebookId), provider);
      await createFolder(getNotebookNotesFolder(note.notebookId), provider);
    } else {
      await createFolder(`${ROOT_FOLDER}/quickNotes`, provider);
    }
  }
  await createFolder(mediaFolder, provider);

  // Get list of existing files on server to avoid unnecessary uploads
  let remoteFiles = [];
  try {
    remoteFiles = await listFilesWith(provider, mediaFolder);
  } catch (_e) {
    // Ignore error if folder is empty/new
  }
  const remoteNames = new Set(remoteFiles.map((f) => f.name));

  // Prepare upload tasks for items that need uploading.
  // Deduplicate by fileId up front — pdf-page items all share the same fileId
  // (the PDF binary), so we must not fetch/upload it 500 times.
  const uploadTasks = [];
  const seenIds = new Set();
  const itemsToSync = [];
  for (const item of note.media || []) {
    if (item.fileId && !seenIds.has(item.fileId)) {
      seenIds.add(item.fileId);
      itemsToSync.push(item);
    }
  }
  if (note.pdfSource && !seenIds.has(note.pdfSource)) {
    seenIds.add(note.pdfSource);
    itemsToSync.push({ fileId: note.pdfSource, id: "pdf-source" });
  }
  for (const rec of note.recordings || []) {
    if (!rec.deleted && rec.fileId && !seenIds.has(rec.fileId)) {
      seenIds.add(rec.fileId);
      itemsToSync.push({ fileId: rec.fileId, id: rec.id });
    }
  }

  // Only the name decides whether a file is uploaded, and the name needs only the stored
  // MIME type: the content is read (and with local encryption decrypted) later, one file
  // at a time under the media budget, and only for a file the server does not have.
  for (const item of itemsToSync) {
    const fileId = item.fileId;
    if (!fileId) continue;

    const info = await getFileInfo(fileId);
    if (!info) {
      console.warn(`[Sync] Local file not found for media item ${item.id} (fileId: ${fileId})`);
      continue;
    }

    const filename = `${fileId}${extFromMime(info.type)}`;
    if (!remoteNames.has(filename)) {
      uploadTasks.push({ fileId, filename, size: info.size, path: `${mediaFolder}/${filename}` });
    }
  }

  // Upload in parallel batches
  if (uploadTasks.length > 0) {
    const MEDIA_UPLOAD_CONCURRENCY = 3;
    const uploadResults = await runInBatches(
      uploadTasks,
      MEDIA_UPLOAD_CONCURRENCY,
      async (task) => {
        // The plain file, plus its encrypted copy for an encrypted provider
        const budgetCost = (provider.encrypted ? 2 : 1) * (task.size ?? 0);
        const release = await acquireMediaBudget(budgetCost);
        let blob = null;
        try {
          try {
            blob = await getFile(task.fileId);
          } catch (error) {
            // Encrypted with another key, or damaged: it can never be uploaded from here,
            // and must not hold up the rest of the note (a locked app still throws)
            if (!isUnreadableFileError(error)) throw error;
            console.warn(`[Sync] Skipping unreadable local file ${task.filename}`);
            return { success: true, filename: task.filename, skipped: true };
          }
          if (!blob) {
            console.warn(`[Sync] Local file ${task.filename} disappeared before its upload`);
            return { success: true, filename: task.filename, skipped: true };
          }
          console.log(`[Sync] Uploading media file: ${task.filename}`);
          await uploadFile(task.path, blob, null, null, { provider });
          return { success: true, filename: task.filename };
        } catch (error) {
          console.error(`[Sync] Failed to upload media file ${task.filename}:`, error);
          return { success: false, filename: task.filename, error };
        } finally {
          blob = null;
          release();
        }
      },
    );
    const anyFailed = uploadResults.some((r) => !r.success);
    if (anyFailed) return false;
  }
  return true;
}

/**
 * Clean up orphaned media files from Nextcloud
 * Deletes files in the media folder that are no longer referenced by the note
 * @param {Object} note - Note with media array and deletedMedia array
 */
async function cleanupOrphanedMedia(note, provider = getProvider()) {
  // Cannot determine which media is orphaned when fields are encrypted blobs.
  if (note.media !== undefined && !Array.isArray(note.media)) return;
  const mediaFolder = getNoteMediaFolder(note.id, note.notebookId);

  // Get list of files currently on server
  let remoteFiles = [];
  try {
    remoteFiles = await listFilesWith(provider, mediaFolder);
  } catch (_e) {
    // Folder doesn't exist, nothing to clean up
    return;
  }

  if (remoteFiles.length === 0) return;

  // Build set of valid fileIds that should exist
  const validFileIds = new Set();
  if (note.media) {
    for (const item of note.media) {
      if (item.fileId) validFileIds.add(item.fileId);
    }
  }
  if (note.pdfSource) {
    validFileIds.add(note.pdfSource);
  }
  if (Array.isArray(note.recordings)) {
    for (const rec of note.recordings) {
      if (!rec.deleted && rec.fileId) validFileIds.add(rec.fileId);
    }
  }

  // Find orphaned files (files on server not referenced in note.media)
  const orphanedFiles = remoteFiles.filter((file) => {
    // Extract fileId from filename (filename format: {fileId}.{ext})
    const dotIndex = file.name.lastIndexOf(".");
    const fileId = dotIndex > 0 ? file.name.substring(0, dotIndex) : file.name;
    return !validFileIds.has(fileId);
  });

  // Delete orphaned files
  if (orphanedFiles.length > 0) {
    console.log(
      `[Sync] Cleaning up ${orphanedFiles.length} orphaned media files for note ${note.id}`,
    );
    for (const file of orphanedFiles) {
      try {
        await deleteFile(`${mediaFolder}/${file.name}`, provider);
        console.log(`[Sync] Deleted orphaned media file: ${file.name}`);
      } catch (error) {
        console.warn(`[Sync] Failed to delete orphaned media file ${file.name}:`, error);
      }
    }
  }
}

/**
 * Download media files for a note that are missing locally.
 * Returns a Set of fileIds that were expected but not found on the server,
 * so callers can mark the note for re-upload (self-healing).
 */
async function downloadNoteMedia(note, preloadedRemoteFiles = null, provider = getProvider()) {
  if (note.media !== undefined && !Array.isArray(note.media)) {
    console.warn(
      `[Sync] Media check skipped for note ${note.id}: media is not an array (${typeof note.media}) — still encrypted?`,
    );
    return new Set();
  }
  const hasRecordings = Array.isArray(note.recordings) && note.recordings.some((r) => !r.deleted);

  if ((!note.media || note.media.length === 0) && !note.pdfSource && !hasRecordings) {
    console.log(
      `[Sync] Media check for note ${note.id}: nothing to fetch (media=${note.media?.length ?? 0} pdfSource=${Boolean(note.pdfSource)} recordings=${Array.isArray(note.recordings) ? note.recordings.length : typeof note.recordings})`,
    );
    return new Set();
  }

  const mediaFolder = getNoteMediaFolder(note.id, note.notebookId);
  let remoteFiles = preloadedRemoteFiles;

  // Collect unique file IDs (media items + pdfSource + recordings).
  // pdf-page items all share the same fileId (the PDF binary) — deduplicate
  // up front so we never iterate 500 items to do a single checkFileExists.
  const seenIds = new Set();
  const itemsToDownload = [];
  for (const item of note.media || []) {
    if (item.fileId && !seenIds.has(item.fileId)) {
      seenIds.add(item.fileId);
      itemsToDownload.push(item);
    }
  }
  if (note.pdfSource && !seenIds.has(note.pdfSource)) {
    seenIds.add(note.pdfSource);
    itemsToDownload.push({ fileId: note.pdfSource });
  }
  for (const rec of note.recordings || []) {
    if (!rec.deleted && rec.fileId && !seenIds.has(rec.fileId)) {
      seenIds.add(rec.fileId);
      itemsToDownload.push({ fileId: rec.fileId });
    }
  }

  const missingOnServer = new Set();

  console.log(
    `[Sync] Media check for note ${note.id}: ${itemsToDownload.length} file id(s) referenced`,
  );

  for (const item of itemsToDownload) {
    const fileId = item.fileId;
    if (!fileId) continue;

    // Check if file exists locally
    const existing = await checkFileExists(fileId);
    if (existing) continue;
    console.log(`[Sync] Media check: note ${note.id} is missing ${fileId} locally — fetching`);

    // Need to find the remote filename. It should be fileId + extension.
    // Since we don't store the extension in the note JSON explicitly in all versions,
    // we list the folder once to find the matching file.
    if (!remoteFiles) {
      try {
        remoteFiles = await listFilesWith(provider, mediaFolder);
      } catch (e) {
        console.warn(`[Sync] Failed to list media folder ${mediaFolder}:`, e);
        return missingOnServer; // Stop if folder doesn't exist
      }
    }

    const remoteFile = remoteFiles.find((f) => f.name.startsWith(fileId));
    if (remoteFile) {
      console.log(`[Sync] Downloading media file: ${remoteFile.name}`);
      // Download as binary. releaseBudget is held until the blob is persisted,
      // so the in-flight cap covers the whole lifetime of the payload in memory.
      const { content, releaseBudget } = await downloadFile(
        `${mediaFolder}/${remoteFile.name}`,
        true,
        provider,
      );

      try {
        if (content) {
          // Infer mime type from extension — the server's Content-Type is often
          // application/octet-stream for WebDAV GETs. blob.slice() retypes without
          // copying the payload (it shares the same underlying blob data), unlike
          // `new Blob([arrayBuffer])`, which duplicated the whole file in memory.
          const ext = remoteFile.name.substring(remoteFile.name.lastIndexOf("."));
          const mime = mimeFromExt(ext);
          const blob = content.type === mime ? content : content.slice(0, content.size, mime);
          await saveFile(blob, fileId);
        }
      } finally {
        releaseBudget?.();
      }
    } else {
      console.warn(
        `[Sync] Media file ${fileId} not found in remote folder ${mediaFolder} (${remoteFiles.length} file(s) listed) — note ${note.id} needs re-upload`,
      );
      missingOnServer.add(fileId);
    }
  }

  return missingOnServer;
}

function fetchRemoteState(rootPath = ROOT_FOLDER, options = {}, provider = getProvider()) {
  return provider.listTree(rootPath, options);
}

function listFilesWith(provider, path, options = {}) {
  return provider.list(path, options);
}

/** List the files of one folder. */
export function listFiles(path, options = {}) {
  return listFilesWith(getProvider(), path, options);
}

// ─── The open note, on its own (liveNoteSync.js) ─────────────────────────────
// While a note is open and the user writes, it is synced by itself: these are
// its requests. The main thread only moves strings; parsing, merging and saving
// happen in the storage worker (review P4, 4.3).

/** The etag of one file on the server, or null when it is not there. */
export function remoteFileEtag(path) {
  return getProvider().etagOf(path);
}

/** A note file's text as stored on the server, with its etag; content null when it is not there. */
export function downloadNoteText(path) {
  return downloadFile(path);
}

/**
 * Upload a note file prepared elsewhere (already JSON), conditionally on `ifMatch`.
 * @returns {Promise<string>} the new etag; throws with status 412 when the server moved on
 */
export function uploadNoteText(path, body, modified, ifMatch) {
  return uploadFile(path, body, modified, ifMatch);
}

/**
 * Check whether the server has note changes that the local client hasn't seen yet.
 * Uses a single Depth:1 PROPFIND against the notebook's notes folder — cheap, no content download.
 * @param {string|null} notebookId - Notebook to check, or null for quick notes
 * @param {Array<{id: string, lastSyncedEtag: string|null}>} localNotes - Local note index stubs
 * @returns {Promise<boolean>} true if at least one remote note etag differs from local
 */
export async function hasRemoteChanges(notebookId, localNotes) {
  const provider = getProvider();
  if (!(await isAuthenticated(provider))) return false;
  // Nothing left to look at, and asking would fail (and warn) on every live check
  if (notebookId && isShareEnded(notebookId)) return false;

  try {
    const folder = notebookId ? getNotebookNotesFolder(notebookId) : `${ROOT_FOLDER}/quickNotes`;

    const remoteFiles = await listFilesWith(provider, folder);
    const localEtagMap = new Map(localNotes.map((n) => [n.id, n.lastSyncedEtag]));

    for (const file of remoteFiles) {
      if (!file.name.endsWith(".json")) continue;
      const noteId = file.name.slice(0, -5);
      // undefined !== etag catches new remote notes local doesn't know about
      if (localEtagMap.get(noteId) !== file.etag) return true;
    }
    return false;
  } catch (e) {
    console.warn("[Sync] hasRemoteChanges check failed, assuming no changes:", e);
    return false;
  }
}

/** List the folders of one folder. */
export function listFolders(path) {
  return getProvider().listFolders(path);
}

function deleteFile(path, provider = getProvider()) {
  return provider.remove(path);
}

/**
 * Read-modify-write a remote tombstone with optimistic concurrency.
 * Re-reads the tombstone and re-applies `mutate` on every attempt, uploading
 * with If-Match (or If-None-Match: * when creating) so a concurrent writer on
 * another device causes a 412 retry instead of having its entries silently
 * overwritten (lost entries make deleted notes resurrect).
 * A tombstone that exists but fails to parse aborts the operation — replacing
 * it with an empty one would wipe the deletion history.
 * @param {string} tombstonePath
 * @param {Function} mutate - (tombstone) => void, applied to the freshly-read tombstone
 */
async function updateRemoteTombstone(tombstonePath, mutate, provider = getProvider()) {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    const { content, etag } = await downloadFile(tombstonePath, false, provider);
    const tombstone = content ? JSON.parse(content) : createEmptyTombstone();
    mutate(tombstone);
    cleanupOldTombstones(tombstone);
    try {
      await uploadFile(tombstonePath, JSON.stringify(tombstone, null, 2), null, etag, {
        requireAbsent: !etag,
        provider,
      });
      return;
    } catch (e) {
      if (e.status !== 412 || attempt >= MAX_ATTEMPTS) throw e;
      // Lost the race against another device — re-read and retry
      console.warn(`[Sync] Tombstone ${tombstonePath} changed concurrently, retrying update`);
    }
  }
}

/**
 * Purge a batch of items remotely: delete files FIRST, then record the ids in
 * the tombstone, then clean up local stubs — each step only for items whose
 * deletion succeeded (prevents data loss if the tombstone write succeeds but
 * the deletion fails). Shared by syncNotebooks and syncNotes.
 * @returns {Array} per-item results tagged with action:"purge"
 */
async function purgeRemoteItems(
  items,
  { deleteRemote, tombstonePath, addTombstone, cleanupLocal, provider = getProvider() },
) {
  const deleteResults = await runInBatches(items, 5, async (item) => {
    try {
      await deleteRemote(item);
      return { success: true, id: item.id, action: "purge" };
    } catch (e) {
      console.error(`[Sync] Failed to delete purged item ${item.id}:`, e);
      return { success: false, id: item.id, error: e.message, action: "purge" };
    }
  });

  const succeeded = deleteResults.filter((r) => r.success);
  if (succeeded.length > 0) {
    await updateRemoteTombstone(
      tombstonePath,
      (tombstone) => {
        for (const r of succeeded) addTombstone(tombstone, r.id);
      },
      provider,
    );
    for (const r of succeeded) await cleanupLocal(r.id);
  }
  return deleteResults;
}

/**
 * Aggregate per-item batch results into the summary shape returned by
 * syncNotebooks/syncNotes. Successful purges count neither as uploads nor failures.
 */
async function aggregateSyncResults(batchResults) {
  const results = { uploaded: 0, failed: 0, errors: [], uploadedIds: [], metadata: {} };
  for (const res of batchResults) {
    if (!res.success) {
      results.failed++;
      results.errors.push({ id: res.id, error: res.error });
      continue;
    }
    if (res.action === "purge") continue;
    results.uploaded++;
    results.uploadedIds.push(res.id);
    results.metadata[res.id] = {
      etag: typeof res.etag === "string" ? res.etag : null,
      // Text the server now holds (notes only) — becomes the next merge baseline
      baseContent: res.baseContent,
    };
    // Clear previousNotebookId now that the move has been synced to Nextcloud
    if (res.hadPreviousLocation) await clearNoteMoveFlag(res.id);
  }
  return results;
}

/**
 * Ensure all required folders for hierarchical structure exist
 */
async function ensureHierarchicalStructure(provider = getProvider()) {
  const folders = getAllRequiredFolders();
  for (const folder of folders) {
    await createFolder(folder, provider);
  }
}

/**
 * Sync notebooks to Nextcloud (hierarchical structure)
 * @param {Array} notebooks
 * @param {{rules?: PassRules}} [options] - what the pass may do (a share: no folders, no purges)
 */
export async function syncNotebooks(
  notebooks,
  { rules = OWN_TREE_RULES, provider = getProvider() } = {},
) {
  await requireAuthenticated(provider);

  // Ensure hierarchical folder structure exists
  if (rules.repairTree) await ensureHierarchicalStructure(provider);

  // Separate purged notebooks from active ones
  const purgedNotebooks = rules.deleteRemote ? notebooks.filter((n) => n.purged) : [];
  const activeNotebooks = notebooks.filter((n) => !n.purged);
  const purgedResults = [];

  if (purgedNotebooks.length > 0) {
    try {
      purgedResults.push(
        ...(await purgeRemoteItems(purgedNotebooks, {
          deleteRemote: (nb) => {
            console.log(`[Sync] Deleting remote notebook ${nb.id}`);
            return deleteRemoteNotebook(nb.id, provider);
          },
          tombstonePath: getGlobalNotebookTombstonePath(),
          addTombstone: addNotebookTombstone,
          cleanupLocal: async (id) => {
            await permanentlyDeleteNotesInNotebook(id);
            await permanentlyDeleteNotebook(id);
          },
          provider,
        })),
      );
    } catch (error) {
      console.error("[Sync] Failed to process purged notebooks:", error);
    }
  }

  const CONCURRENCY = 5;

  const uploadResults = await runInBatches(
    activeNotebooks,
    CONCURRENCY,
    async (notebook) => {
      try {
        if (rules.repairTree) {
          // Create notebook folder
          await createFolder(getNotebookFolder(notebook.id), provider);

          // Create notes subfolder
          await createFolder(getNotebookNotesFolder(notebook.id), provider);
        }

        // Upload notebook metadata
        const path = getNotebookPath(notebook.id);
        const syncedNotebook = {
          // Sharing fields describe this user's relationship to the notebook; the
          // file is the notebook's, shared with every collaborator
          ...stripLocalFields(notebook),
          synced: true,
          // Keep original modified timestamp to preserve history
        };
        const content = JSON.stringify(syncedNotebook, null, 2);

        const etag = await uploadFile(
          path,
          content,
          syncedNotebook.modified,
          notebook.lastSyncedEtag,
          { provider },
        );
        return { success: true, id: notebook.id, etag };
      } catch (error) {
        console.error(`Failed to sync notebook ${notebook.id}:`, error);
        return { success: false, id: notebook.id, error: error.message };
      }
    },
    tickSyncProgress,
  );

  return aggregateSyncResults([...purgedResults, ...uploadResults]);
}

/**
 * Sync notes to Nextcloud (hierarchical structure)
 * @param {Array} notes
 * @param {{rules?: PassRules}} [options] - what the pass may do. In a share writes stay
 *   inside what it grants: no folders outside the media folder are created, and
 *   nothing is deleted (no purges, no moves, no orphaned-media cleanup).
 */
export async function syncNotes(notes, { rules = OWN_TREE_RULES, provider = getProvider() } = {}) {
  await requireAuthenticated(provider);

  // Ensure hierarchical folder structure exists
  if (rules.repairTree) await ensureHierarchicalStructure(provider);

  // Separate purged notes from active notes
  const purgedNotes = rules.deleteRemote ? notes.filter((n) => n.purged) : [];
  const activeNotes = notes.filter((n) => !n.purged);
  const purgedResults = [];

  // Process purged notes grouped by notebook to avoid tombstone race conditions
  // Delete files FIRST, then update tombstone to prevent data loss
  if (purgedNotes.length > 0) {
    const byNotebook = {};
    for (const note of purgedNotes) {
      const key = note.notebookId || "quickNotes";
      if (!byNotebook[key]) byNotebook[key] = [];
      byNotebook[key].push(note);
    }

    for (const [key, groupNotes] of Object.entries(byNotebook)) {
      const notebookId = key === "quickNotes" ? null : key;
      const tombstonePath = notebookId
        ? getNotebookTombstonePath(notebookId)
        : getQuickNotesTombstonePath();

      try {
        purgedResults.push(
          ...(await purgeRemoteItems(groupNotes, {
            deleteRemote: async (note) => {
              await deleteFile(getNotePath(note.id, note.notebookId), provider);
              // Ignore if media folder doesn't exist
              await deleteFile(getNoteMediaFolder(note.id, note.notebookId), provider).catch(
                () => {},
              );
            },
            tombstonePath,
            addTombstone: addNoteTombstone,
            cleanupLocal: async (id) => {
              await permanentlyDeleteNote(id);
              console.log(`[Sync] Purged note ${id} completely`);
            },
            provider,
          })),
        );
      } catch (error) {
        console.error(`[Sync] Failed to process purged notes group for ${key}:`, error);
        // Mark all in group as failed
        for (const note of groupNotes) {
          purgedResults.push({
            success: false,
            id: note.id,
            error: error.message,
            action: "purge",
          });
        }
      }
    }
  }

  const CONCURRENCY = 5;

  // Pre-process moves: group by old notebook so the tombstone read-modify-write
  // for each source location is done serially, preventing concurrent overwrites
  // that would drop tombstone entries and cause ghost notes on other devices.
  const movedNotes = rules.deleteRemote
    ? activeNotes.filter((n) => n.previousNotebookId !== undefined)
    : [];
  if (movedNotes.length > 0) {
    // Group by old notebook key
    const byOldNotebook = {};
    for (const note of movedNotes) {
      const key = note.previousNotebookId ?? "quickNotes";
      if (!byOldNotebook[key]) byOldNotebook[key] = [];
      byOldNotebook[key].push(note);
    }

    for (const [key, groupNotes] of Object.entries(byOldNotebook)) {
      const oldNotebookId = key === "quickNotes" ? null : key;
      const tombstonePath = oldNotebookId
        ? getNotebookTombstonePath(oldNotebookId)
        : getQuickNotesTombstonePath();

      // Delete old files concurrently (each is an independent path — no collision risk)
      await runInBatches(groupNotes, CONCURRENCY, async (note) => {
        const oldNotePath = getNotePath(note.id, oldNotebookId);
        const oldMediaFolder = getNoteMediaFolder(note.id, oldNotebookId);
        await deleteFile(oldNotePath, provider).catch(() => {});
        await deleteFile(oldMediaFolder, provider).catch(() => {});
      });

      // Write tombstone once for the whole group. If this fails the move still
      // completes (note uploads to its new location); only the old-location
      // cleanup marker is missing, so log and continue rather than abort the sync.
      try {
        await updateRemoteTombstone(
          tombstonePath,
          (tombstone) => {
            for (const note of groupNotes) {
              addNoteTombstone(tombstone, note.id);
            }
          },
          provider,
        );
      } catch (e) {
        console.error(`[Sync] Failed to write move tombstone ${tombstonePath}:`, e);
      }

      console.log(
        `[Sync] Cleaned up ${groupNotes.length} moved note(s) from ${key}: ${groupNotes.map((n) => n.id).join(", ")}`,
      );
    }
  }

  const uploader = await getCurrentUserId(provider);
  const uploadResults = await runInBatches(
    activeNotes,
    CONCURRENCY,
    async (note) => {
      try {
        // Get the correct path based on whether note is in a notebook or is a quick note
        const path = getNotePath(note.id, note.notebookId);

        // Log id/path only — never the title (note content must not leak to logs).
        console.log(`Uploading note ${note.id} to ${path}`);

        const syncedNote = {
          ...note,
          synced: true,
          // Keep original modified timestamp to preserve history
        };

        // Decrypt local encryption before syncing media — syncNoteMedia needs a plain media array.
        // decryptNoteFields is a no-op when note.encrypted is falsy.
        const decrypted = await decryptNoteFields(syncedNote);
        let decryptedNote = decrypted.note;
        if (decrypted.failed.length > 0) {
          decryptedNote = await fillUndecryptableFieldsFromServer(
            decryptedNote,
            decrypted.failed,
            path,
            provider,
          );
          if (!decryptedNote) {
            return { success: false, id: note.id, error: "server copy unavailable" };
          }
          // Heal the local copy too: saveNote re-encrypts the recovered fields
          // with the current key, so the next sync decrypts cleanly. modified is
          // kept, so updateNoteEtag still marks the note synced after the upload.
          await saveNote({ ...decryptedNote, synced: false });
        }

        // Sync media files (upload binaries) — must use decrypted media array.
        // If any binary fails to upload, skip the note JSON so synced stays false
        // and the next sync cycle retries (prevents NC from having a note JSON that
        // references media files that don't exist on the server yet).
        const mediaOk = await syncNoteMedia(decryptedNote, { rules, provider });
        if (!mediaOk) {
          console.warn(`[Sync] Skipping JSON upload for note ${note.id} — media upload incomplete`);
          return { success: false, id: note.id, error: "media upload incomplete" };
        }

        // Clean up orphaned media files (deleted from note but still on server).
        // Needs DELETE, which a share never grants: the owner's client does it.
        if (rules.deleteRemote) await cleanupOrphanedMedia(decryptedNote, provider);

        // Strip internal sync tracking fields before uploading.
        // decryptedNote is already plain — Nextcloud always receives readable JSON.
        // Attribution for the other side's merge hint (note-level, see DESIGN §10.3 F)
        const uploaded = noteForUpload(decryptedNote, uploader);

        // Prepare content
        const content = JSON.stringify(uploaded, null, 2);

        // For moved notes, the file at the new path is new — there is no existing etag to match.
        // Passing null omits the If-Match header and avoids a guaranteed 412.
        const uploadEtag = note.previousNotebookId !== undefined ? null : note.lastSyncedEtag;
        const etag = await uploadFile(path, content, syncedNote.modified, uploadEtag, { provider });
        console.log(`Successfully uploaded note ${note.id}`);

        return {
          success: true,
          id: note.id,
          etag,
          baseContent: typeof uploaded.content === "string" ? uploaded.content : undefined,
          hadPreviousLocation: note.previousNotebookId !== undefined,
        };
      } catch (error) {
        console.error(`Failed to sync note ${note.id}:`, error);
        return { success: false, id: note.id, error: error.message };
      }
    },
    tickSyncProgress,
  );

  return aggregateSyncResults([...purgedResults, ...uploadResults]);
}

/**
 * Download all data from Nextcloud (hierarchical structure)
 * Optimized to only download changed files based on ETags
 */
/**
 * @param {Array} localNotebooks
 * @param {Array} localNotes
 * @param {object} [options]
 * @param {{notebookId: string}} [options.shared] - read one notebook shared with this user
 *   (rooted at its registered base) instead of the own tree
 */
export async function downloadAllData(
  localNotebooks = [],
  localNotes = [],
  { shared = null, provider = getProvider() } = {},
) {
  await requireAuthenticated(provider);

  console.log("[Sync] Fetching remote state...");

  // Create maps for fast lookup of local state
  const localNotebooksMap = new Map(localNotebooks.map((n) => [n.id, n]));
  const localNotesMap = new Map(localNotes.map((n) => [n.id, n]));

  const notebooks = [];
  const notes = [];
  const tombstones = new Map(); // Map of notebookId -> tombstone data

  // Step 1: Fetch all remote files in one request
  const root = shared ? getNotebookFolder(shared.notebookId) : ROOT_FOLDER;
  const remoteFiles = await fetchRemoteState(root, { requireRoot: Boolean(shared) }, provider);
  // A shared root holds exactly one notebook, so its files are read relative to it
  const parse = shared
    ? (path) => parseNotebookRelativePath(path.slice(root.length + 1), shared.notebookId)
    : parsePath;

  // Index remote media files for efficient lookup.
  // Map: noteId -> Array of { name, path }
  const remoteMediaMap = new Map();
  for (const file of remoteFiles) {
    const parsed = parse(file.path);
    if (parsed.type === "media" && parsed.noteId) {
      if (!remoteMediaMap.has(parsed.noteId)) {
        remoteMediaMap.set(parsed.noteId, []);
      }
      remoteMediaMap.get(parsed.noteId).push({
        name: parsed.filename,
        path: file.path,
      });
    }
  }

  // Lists of items to download
  const notebooksToDownload = [];
  const notesToDownload = [];
  const tombstonesToDownload = [];
  const mediaCheckQueue = []; // Notes that are unchanged but might need media checks

  // Step 2: Identify what needs downloading
  for (const file of remoteFiles) {
    const parsed = parse(file.path);

    if (parsed.type === "notebook") {
      const local = localNotebooksMap.get(parsed.notebookId);
      // Download if we don't have it or ETag changed. An unsynced shared notebook
      // also needs the owner's file: the share may no longer take the change, and
      // then that file replaces it (fullSync)
      if (!local || local.lastSyncedEtag !== file.etag || (shared && local.synced === false)) {
        notebooksToDownload.push({ ...parsed, path: file.path, etag: file.etag });
      } else {
        // Unchanged: Add stub to result so fullSync knows it exists
        notebooks.push({
          ...local,
          lastSyncedEtag: file.etag, // Ensure it matches remote
        });
      }
    } else if (parsed.type === "note") {
      const local = localNotesMap.get(parsed.noteId);
      // Download if we don't have it or ETag changed
      // Note: For notes, we compare against _currentFileEtag if available, or lastSyncedEtag
      // But local notes store the *remote* etag in lastSyncedEtag.
      if (!local || local.lastSyncedEtag !== file.etag) {
        notesToDownload.push({ ...parsed, path: file.path, etag: file.etag });
      } else {
        // Unchanged: Add stub to result
        notes.push({
          id: local.id,
          notebookId: local.notebookId,
          modified: file.lastModified, // Use remote timestamp for conflict check
          _currentFileEtag: file.etag,
          // We don't need content for unchanged notes unless there's a local conflict,
          // in which case fullSync logic handles it (local modified + remote unchanged = upload local).
        });

        // Two shapes have to pass this gate, and the old condition let neither
        // recording case through:
        //
        //  - `local` is the INDEX entry, and splitNote() strips `fileId` from
        //    the index copy of `recordings` (it keeps id/name/duration/deleted
        //    only). Requiring `r.fileId` here therefore excluded every note
        //    whose media is a recording, encrypted or not.
        //  - On a locally-encrypted note `recordings` and `media` are {data,iv}
        //    blobs rather than arrays, so the Array.isArray test failed too.
        //
        // The queue only decides whether to *look*; downloadNoteMedia re-reads
        // the full note and does the real filtering, so a false positive here
        // costs one cheap check and a false negative costs the binaries
        // permanently. Err toward looking.
        const isEncryptedBlob = (v) =>
          v && typeof v === "object" && typeof v.data === "string" && typeof v.iv === "string";
        const mayHaveMedia =
          (Array.isArray(local.media) && local.media.length > 0) ||
          isEncryptedBlob(local.media) ||
          (Array.isArray(local.recordings) && local.recordings.some((r) => !r.deleted)) ||
          isEncryptedBlob(local.recordings) ||
          Boolean(local.pdfSource);
        if (mayHaveMedia) {
          mediaCheckQueue.push(local);
        }
      }
    } else if (parsed.type === "tombstone") {
      // Always download tombstones for now (they are small and critical)
      tombstonesToDownload.push({ ...parsed, path: file.path });
    }
  }

  console.log(
    `[Sync] Incremental check: ${notebooksToDownload.length} notebooks, ${notesToDownload.length} notes to download.`,
  );
  for (const item of notesToDownload) {
    console.log(`[Sync] Queued for download: note=${item.noteId} path=${item.path}`);
  }

  // Step 3: Download changed items in parallel batches
  const CONCURRENCY = 5;

  startSyncPhase("downloading", notebooksToDownload.length + notesToDownload.length);

  // Download Notebooks
  const downloadedNotebooks = await runInBatches(
    notebooksToDownload,
    CONCURRENCY,
    async (item) => {
      try {
        const { content } = await downloadFile(item.path, false, provider);
        if (content) {
          const notebook = JSON.parse(content);
          // The owner controls this file; it must describe the notebook it is registered as
          if (shared && notebook.id !== shared.notebookId) {
            console.warn(`[Sync] Ignoring shared notebook file claiming id ${notebook.id}`);
            return null;
          }
          notebook.lastSyncedEtag = item.etag;
          return notebook;
        }
      } catch (e) {
        console.error(`Failed to download notebook ${item.notebookId}:`, e);
      }
      return null;
    },
    tickSyncProgress,
  );
  notebooks.push(...downloadedNotebooks.filter((n) => n));

  // IDs of notes whose media was missing on the server — these need a re-upload
  // from the device that has the binaries locally, so we flag them synced=false.
  const notesWithMissingMedia = new Set();

  // Download Notes
  const downloadedNotes = await runInBatches(
    notesToDownload,
    CONCURRENCY,
    async (item) => {
      try {
        const { content } = await downloadFile(item.path, false, provider);
        if (content) {
          const note = JSON.parse(content);
          // A note file of a shared notebook must be that note, in that notebook:
          // otherwise saving it would overwrite one of this user's own notes. Its id
          // also ends up in paths and markup, and another user chose it.
          if (
            shared &&
            (!isSafeId(note.id) ||
              note.id !== item.noteId ||
              (note.notebookId ?? null) !== shared.notebookId)
          ) {
            console.warn(`[Sync] Ignoring shared note file ${item.path}: id or notebook mismatch`);
            return null;
          }
          note._currentFileEtag = item.etag;
          const decrypted = await decryptNoteFromNextcloud(note);

          const missing = await downloadNoteMedia(
            decrypted,
            remoteMediaMap.get(decrypted.id),
            provider,
          );
          if (missing.size > 0) notesWithMissingMedia.add(decrypted.id);

          return decrypted;
        }
        // downloadFile returns { content: null } for a 404 rather than throwing,
        // so an empty body lands here and not in the catch below. Without this
        // the note is dropped from the download set in complete silence and the
        // sync reports "downloaded 0 notes" as though nothing was pending —
        // which is indistinguishable from there being nothing to do.
        console.error(
          `[Sync] Note ${item.noteId} was listed for download but its file is missing or empty: ${item.path}`,
        );
      } catch (e) {
        console.error(`Failed to download note ${item.noteId}:`, e);
      }
      return null;
    },
    tickSyncProgress,
  );
  finishSyncPhase();

  if (downloadedNotes.filter((n) => n).length < notesToDownload.length) {
    console.warn(
      `[Sync] ${notesToDownload.length - downloadedNotes.filter((n) => n).length} of ${notesToDownload.length} queued note download(s) produced nothing — changes made on another device will not appear here.`,
    );
  }
  const keptNotes = downloadedNotes.filter((n) => n);
  console.log(
    `[Sync] Note downloads: queued=${notesToDownload.length} returned=${keptNotes.length} (ids: ${keptNotes.map((n) => n.id).join(", ") || "none"})`,
  );
  notes.push(...keptNotes);

  // Check media for unchanged notes (fix for missing images)
  // Must use getRawNote to get the full content (with fileIds) — the index stub
  // only has {id, name, type, size, deleted} with no fileId, so downloadNoteMedia
  // would skip every item and never download any binaries.
  // Looking at every unchanged note's media and every tombstone: all known in advance
  startSyncPhase("checking", mediaCheckQueue.length + tombstonesToDownload.length);
  if (mediaCheckQueue.length > 0) {
    console.log(`[Sync] Checking media for ${mediaCheckQueue.length} unchanged notes...`);
    await runInBatches(
      mediaCheckQueue,
      CONCURRENCY,
      async (stub) => {
        const remoteMedia = remoteMediaMap.get(stub.id);
        if (!remoteMedia || remoteMedia.length === 0) return;
        const rawNote = await getRawNote(stub.id);
        if (!rawNote) return;

        // getRawNote does NOT decrypt, so on a locally-encrypted note `media` and
        // `recordings` arrive as {data, iv} blobs rather than arrays. Every check
        // inside downloadNoteMedia is array-shaped, so it returned immediately and
        // this whole pass silently did nothing for encrypted notes — their media
        // binaries were never downloaded on any device, no matter how many times
        // the note synced. Decrypt first so the check can actually see the
        // fileIds it is meant to be looking for.
        let fullNote = rawNote;
        if (rawNote.encrypted) {
          try {
            fullNote = await decryptNoteLocally(rawNote);
          } catch (e) {
            console.warn(`[Sync] Note ${stub.id}: cannot check media, local decryption failed:`, e);
            return;
          }
        }

        const missing = await downloadNoteMedia(fullNote, remoteMedia, provider);
        if (missing.size > 0) notesWithMissingMedia.add(stub.id);
      },
      tickSyncProgress,
    );
  }

  // Download Tombstones
  const downloadedTombstones = await runInBatches(
    tombstonesToDownload,
    CONCURRENCY,
    async (item) => {
      try {
        const { content } = await downloadFile(item.path, false, provider);
        if (content) {
          const key = item.notebookId || "quickNotes";
          return { key, data: JSON.parse(content) };
        }
      } catch (e) {
        console.error(`Failed to download tombstone ${item.path}:`, e);
      }
      return null;
    },
    tickSyncProgress,
  );
  finishSyncPhase();

  downloadedTombstones.forEach((t) => {
    if (t) tombstones.set(t.key, t.data);
  });

  return { notebooks, notes, tombstones, remoteMediaMap, notesWithMissingMedia };
}

/**
 * Merge a locally-encrypted note with its remote counterpart.
 *
 * `attemptMerge` refuses encrypted notes outright, because it must also be safe
 * to call from the Web Worker, which holds no key. Both callers then fell back
 * to "local wins, remote's edits are lost" — which silently discarded whatever
 * the other device had added. For a note edited on two devices that meant one
 * side's recordings, media and strokes vanished on every sync, with no conflict
 * raised and nothing in the log.
 *
 * fullSync runs on the main thread, where the key IS available (syncNotes
 * already decrypts these same notes to upload them), so the note can be
 * decrypted first and then merged like any other. A field that cannot be
 * decrypted is taken from the remote before merging. Returns null when the app
 * is locked, leaving the caller's existing local-wins fallback in place.
 *
 * @returns {Promise<Object|null>} the merged PLAIN note, or null
 */
async function attemptMergeEncrypted(fullLocal, remote, opts) {
  if (!isAppUnlocked()) {
    console.warn(
      `[Sync] Note ${fullLocal.id}: app is locked, cannot merge encrypted note — local will win and the remote's edits will be lost.`,
    );
    return null;
  }

  let plainLocal;
  try {
    const decrypted = await decryptNoteFields(fullLocal);
    // A field this client cannot read holds no local edits (see
    // decryptNoteFields), so the remote's copy is the only one worth keeping.
    // Merged as an empty value instead, it could win against the remote's.
    plainLocal = takeFieldsFrom(decrypted.note, decrypted.failed, remote);
  } catch (e) {
    console.warn(`[Sync] Note ${fullLocal.id}: could not decrypt for merge:`, e);
    return null;
  }

  // decryptNoteFields clears `encrypted`, so attemptMerge no longer refuses.
  // The merged note is plain; saveNote re-encrypts it on the way back to disk,
  // and syncNotes uploads Nextcloud-side plain as it always has.
  return attemptMerge(plainLocal, remote, opts);
}

/**
 * Full sync: upload local changes and download remote changes
 * Uses timestamp-based conflict resolution (newer wins)
 *
 * With `shared`, syncs ONE notebook shared with this user, read from its
 * registered base instead of the own tree (DESIGN §5.3-5.5). The sharer owns that
 * folder, so the pass obeys what the share allows (see PassRules): nothing is
 * created, repaired, purged or deleted there; with a read-only share nothing is
 * uploaded, and local changes are reported in `strandedNoteIds` instead; a note
 * the sharer purged stays purged.
 * A missing root throws SharedRootMissingError before anything is classified.
 *
 * @param {Array} localNotebooks
 * @param {Array} localNotes
 * @param {object} [options]
 * @param {{notebookId: string, canEdit: boolean}} [options.shared]
 */
export async function fullSync(localNotebooks, localNotes, { shared = null } = {}) {
  const provider = getProvider();
  await requireAuthenticated(provider);
  // Before anything is listed or uploaded: the folder is still the one this device set
  // up (cloud providers: key check or marker, see cloudService.js). Throws if it is not.
  if (!shared) await provider.verifyFolder?.();

  const rules = passRules(shared);
  // Notes whose local changes can no longer be uploaded (shared roots only)
  const stranded = new Set();

  console.log("Starting full sync...");
  console.log(`Local data: ${localNotebooks.length} notebooks, ${localNotes.length} notes`);
  console.log(`Unsynced notes: ${localNotes.filter((n) => n.synced === false).length}`);

  // Cache of full note objects loaded on demand. localNotes may contain lightweight metadata
  // stubs (no strokes/content) when called from performSync. We only fetch the full object
  // for notes that actually need to be uploaded or merged — typically just 1 note per sync.
  const fullNoteCache = new Map();
  async function getFullNote(stub) {
    if (fullNoteCache.has(stub.id)) return fullNoteCache.get(stub.id);
    // Use getRawNote (no decryption) so this is safe to call from a Web Worker.
    // The sync layer applies Nextcloud-level encryption separately in syncNotes().
    const full = await getRawNote(stub.id);
    if (full) fullNoteCache.set(stub.id, full);
    return full ?? stub; // fall back to stub if note was deleted between sync start and now
  }

  // Merge inputs: the baseline text both sides last agreed on, and who "local"
  // is, so a conflicting block can say whose version it is. A baseline that
  // cannot be read only costs the three-way merge, never the sync.
  const localAuthor = await getCurrentUserId(provider);
  const mergeOptionsFor = async (noteId) => {
    let base = null;
    try {
      base = await getNoteBase(noteId);
    } catch (e) {
      console.warn(`[Sync] Note ${noteId}: merge baseline unavailable:`, e);
    }
    return { base, localAuthor };
  };

  // Step 1: Download remote data first
  const remoteData = await downloadAllData(localNotebooks, localNotes, { shared, provider });

  // Step 2: Merge notebooks (newer wins)
  const notebooksToUpload = [];
  const notebooksToDownload = [];
  const notebooksToDelete = [];
  const notesToDelete = [];
  const noteEtagsToUpdate = []; // Notes whose etag changed on server but content is not newer
  // Notes saved locally as a merge with the server's version: what they show changed,
  // although nothing was downloaded (an open editor must take the merge in)
  const mergedNoteIds = [];
  const conflicts = { notebooks: [], notes: [] };

  // Self-heal: notes whose media files were missing on the server need re-upload
  // from whichever device holds the local binaries. Mark them synced=false so
  // the note-classification loop below will queue them for upload.
  if (remoteData.notesWithMissingMedia.size > 0 && rules.upload) {
    console.log(
      `[Sync] ${remoteData.notesWithMissingMedia.size} note(s) have missing remote media — marking for re-upload: ${[...remoteData.notesWithMissingMedia].join(", ")}`,
    );
    for (const noteId of remoteData.notesWithMissingMedia) {
      const stub = localNotes.find((n) => n.id === noteId);
      if (stub && stub.synced !== false) {
        await saveNote({ ...(await getFullNote(stub)), synced: false });
      }
    }
    // Refresh localNotes map so the classification loop sees the updated synced flag.
    for (const note of localNotes) {
      if (remoteData.notesWithMissingMedia.has(note.id)) {
        note.synced = false;
      }
    }
  }

  // Create maps for quick lookup
  const localNotebookMap = new Map(localNotebooks.map((n) => [n.id, n]));
  const remoteNotebookMap = new Map(remoteData.notebooks.map((n) => [n.id, n]));

  // Check which local notebooks should be uploaded
  for (const local of localNotebooks) {
    // PRIORITY: If notebook is purged locally, queue it for processing immediately.
    if (local.purged) {
      if (rules.deleteRemote) notebooksToUpload.push(local);
      continue;
    }

    const remote = remoteNotebookMap.get(local.id);

    if (!remote) {
      if (!rules.repairTree) {
        // A shared notebook's file is the sharer's: if it is missing, their
        // folder is broken and their client heals it. Never created from here.
        console.warn(`[Sync] Shared notebook ${local.id}: _notebook.json missing, skipping`);
        continue;
      }

      // Check global tombstone for deletion
      const globalTombstone = remoteData.tombstones.get("global_notebooks");
      const isDeletedRemotely = globalTombstone?.notebooks?.some((t) => t.id === local.id);

      if (isDeletedRemotely) {
        if (local.synced === false && !local.deleted) {
          // Conflict: Deleted remotely, Modified locally. Restore (re-upload).
          console.log(
            `[Sync] Notebook ${local.id} deleted remotely but modified locally. Restoring.`,
          );
          notebooksToUpload.push({ ...local, lastSyncedEtag: null });
        } else {
          console.log(`[Sync] Notebook ${local.id} deleted remotely. Deleting locally.`);
          notebooksToDelete.push(local.id);
        }
        continue;
      }

      // For notebooks, if it's missing remotely and we are synced, we usually re-upload (self-heal).
      // There isn't a global tombstone for notebooks currently.
      if (local.synced === false) {
        notebooksToUpload.push({ ...local, lastSyncedEtag: null });
      } else {
        console.log(`[Sync] Notebook ${local.id} missing on server. Re-uploading.`);
        notebooksToUpload.push({ ...local, lastSyncedEtag: null });
      }
      continue;
    }

    // A rename or recolour the share no longer accepts (the owner made it view
    // only meanwhile): the owner's version replaces it, or it would stay unsynced
    // for good and make leaving the share warn about changes that cannot be saved
    if (!rules.upload && local.synced === false) {
      notebooksToDownload.push(remote);
      continue;
    }

    // A collaborator may rename or recolor; a read-only recipient never uploads
    const isModifiedLocally = local.synced === false && rules.upload;
    const isModifiedRemotely = local.lastSyncedEtag !== remote.lastSyncedEtag;

    if (isModifiedLocally && isModifiedRemotely) {
      // Notebooks have no mergeable content (title/description/color only), so
      // resolve modified-both-sides by last-write-wins instead of surfacing a
      // conflict that nothing downstream resolves (which left the notebook
      // permanently stuck unsynced).
      if ((remote.modified || 0) > (local.modified || 0)) {
        console.log(`[Sync] Notebook ${local.id} conflict → remote is newer, downloading`);
        notebooksToDownload.push(remote);
      } else {
        // Local wins: upload using the remote's current etag as If-Match base
        console.log(`[Sync] Notebook ${local.id} conflict → local is newer, uploading`);
        notebooksToUpload.push({ ...local, lastSyncedEtag: remote.lastSyncedEtag });
      }
    } else if (isModifiedLocally) {
      notebooksToUpload.push(local);
    } else if (isModifiedRemotely) {
      notebooksToDownload.push(remote);
    }
  }

  // Check which remote notebooks should be downloaded (a shared root holds only
  // the one notebook it is registered as, which is always local)
  for (const remote of remoteData.notebooks) {
    if (!localNotebookMap.has(remote.id)) {
      notebooksToDownload.push(remote);
    }
  }

  // Step 3: Merge notes (newer wins)
  const notesToUpload = [];
  const notesToDownload = [];

  const localNoteMap = new Map(localNotes.map((n) => [n.id, n]));
  const remoteNoteMap = new Map(remoteData.notes.map((n) => [n.id, n]));

  // Check which local notes should be uploaded
  startSyncPhase("comparing", localNotes.length);
  for (const local of localNotes) {
    tickSyncProgress();
    // Nothing may be uploaded: keep the change, and do not overwrite it with the remote copy
    if (!rules.upload && local.synced === false && !local.purged) {
      stranded.add(local.id);
      continue;
    }

    // PRIORITY: If note is purged locally, queue it for processing immediately.
    // This bypasses conflict checks because purge is a final destructive action.
    if (local.purged) {
      // Deleting from a share is never allowed, so nothing is purged through one
      if (!rules.deleteRemote) continue;
      // If the parent notebook is also being purged in this sync, skip processing this note.
      // The notebook purge will delete the entire folder structure, so individual note deletion is redundant and will fail.
      const parentNotebookPurged =
        local.notebookId && notebooksToUpload.some((n) => n.id === local.notebookId && n.purged);
      if (parentNotebookPurged) {
        continue;
      }
      // Purge only needs id/notebookId — stub is sufficient, no need for full note.
      notesToUpload.push(local);
      continue;
    }

    const remote = remoteNoteMap.get(local.id);

    if (!remote) {
      // Check tombstones to see if it was deleted remotely
      const tombstoneKey = local.notebookId || "quickNotes";
      const tombstone = remoteData.tombstones.get(tombstoneKey);
      const isDeletedRemotely = tombstone?.notes?.some((t) => t.id === local.id);

      if (isDeletedRemotely) {
        if (local.synced === false && !local.deleted && !rules.resurrectPurged) {
          // The sharer purged it: an unsynced edit is stranded, not resurrected
          stranded.add(local.id);
        } else if (local.synced === false && !local.deleted) {
          // Conflict: Deleted remotely, Modified locally. Strategy: Restore (re-upload).
          console.log(
            `[Sync] Note ${local.id} was deleted remotely but modified locally. Restoring.`,
          );
          notesToUpload.push({ ...(await getFullNote(local)), lastSyncedEtag: null });
        } else {
          // Deleted remotely, no local changes. Delete locally.
          console.log(`[Sync] Note ${local.id} was deleted remotely. Deleting locally.`);
          notesToDelete.push(local.id);
        }
      } else if (rules.upload) {
        // Not in tombstone -> Missing/Corrupted -> Re-upload (Self-healing).
        // In a share CREATE covers this; a read-only share cannot heal anything.
        if (local.synced === true) {
          console.log(`[Sync] Note ${local.id} missing on server. Re-uploading.`);
        }
        notesToUpload.push({ ...(await getFullNote(local)), lastSyncedEtag: null });
      }
      continue;
    }

    const isModifiedLocally = local.synced === false;
    // A note is modified remotely if the current file etag differs from our last synced etag
    // Since we don't store lastSyncedEtag in Nextcloud JSON, we compare with _currentFileEtag
    const isModifiedRemotely = local.lastSyncedEtag !== remote._currentFileEtag;

    if (isModifiedLocally && isModifiedRemotely) {
      const fullLocal = await getFullNote(local);

      // Locally-encrypted notes cannot be merged in the worker (no decryption key).
      // Treat as "local wins": upload the local version using the remote etag as the
      // If-Match base so the PUT succeeds even though remote changed.
      if (local.restoredAt) {
        // Restored from a backup and not uploaded since. The user asked for this
        // exact version back, and a merge would re-apply the server's strokes and
        // stroke deletions on top of it, undoing the restore. Local wins outright,
        // with the remote etag as the If-Match base so the PUT succeeds. The
        // marker is cleared by updateNoteEtag once the upload lands.
        console.log(`[Sync:classify] note=${local.id} -> restored from backup, local-wins upload`);
        notesToUpload.push({ ...fullLocal, lastSyncedEtag: remote._currentFileEtag });
      } else if (local.encrypted) {
        const merged = await attemptMergeEncrypted(
          fullLocal,
          remote,
          await mergeOptionsFor(local.id),
        );
        if (merged) {
          console.log(
            `[Sync:classify] note=${local.id} → encrypted merge succeeded, uploading merged`,
          );
          notesToUpload.push({ ...merged, lastSyncedEtag: remote._currentFileEtag });
          // Save locally so this client shows the merged state immediately, and
          // so the other device's additions are not lost if the upload fails.
          // saveNote re-applies local encryption.
          await saveNote({ ...merged, synced: false });
          mergedNoteIds.push(local.id);
        } else {
          // Could not decrypt (locked, or a field written with another key):
          // fall back to the previous behaviour rather than merging blind.
          console.log(
            `[Sync:classify] note=${local.id} → encrypted local-wins upload (merge unavailable)`,
          );
          notesToUpload.push({ ...fullLocal, lastSyncedEtag: remote._currentFileEtag });
        }
      } else {
        const merged = attemptMerge(fullLocal, remote, await mergeOptionsFor(local.id));
        if (merged) {
          console.log(`[Sync:classify] note=${local.id} → merge succeeded, will upload merged`);
          // Use the remote's current file ETag for the upload to succeed via If-Match
          const mergedWithRemoteBase = { ...merged, lastSyncedEtag: remote._currentFileEtag };
          notesToUpload.push(mergedWithRemoteBase);

          // Save merged note locally so the client sees the merged state immediately.
          // Use saveNote (not updateNote) to avoid bumping modified/version, which would
          // falsely trigger the race-condition detector in the post-sync download phase.
          await saveNote({ ...merged, synced: false });
          mergedNoteIds.push(local.id);
        } else {
          console.log(`[Sync:classify] note=${local.id} → merge failed, adding to conflicts`);
          conflicts.notes.push({ local: fullLocal, remote });
        }
      }
    } else if (isModifiedLocally) {
      notesToUpload.push(await getFullNote(local));
    } else if (isModifiedRemotely) {
      // Check if the remote version is actually not newer than our local version.
      // This happens when Nextcloud's server-side versioning causes the PROPFIND getetag to
      // alternate between two etags for the same file — one for an older versioned copy, and
      // one whose mtime matches our local version exactly (the file we last uploaded).
      // In both cases there is no real remote change: skip the download and just accept
      // the remote etag so the next PROPFIND comparison is correct.
      // The guard `!isModifiedLocally` ensures we only skip downloads when local is clean.
      //
      // NOTE: strict equality is intentional. `remote.modified` comes from the downloaded
      // note JSON (millisecond precision), NOT the WebDAV mtime — in true oscillation the
      // remote file IS our own upload, so the timestamps match exactly. A looser tolerance
      // (remote.modified <= local.modified + 2000) was tried before and swallowed genuinely
      // newer remote edits, causing stroke loss (commit e809876). Do not relax this.
      if (
        remote.modified &&
        local.modified &&
        remote.modified === local.modified &&
        !isModifiedLocally
      ) {
        console.log(
          `[Sync:classify] note=${local.id} → etag oscillation detected (remote.modified === local.modified = ${local.modified}). Accepting etag without download.`,
        );
        noteEtagsToUpdate.push({
          id: local.id,
          etag: remote._currentFileEtag,
          modified: local.modified,
        });
      } else if (
        rules.upload &&
        remote.version !== undefined &&
        local.version !== undefined &&
        remote.version < local.version
      ) {
        // Remote was edited from a stale base (remote.version < local.version).
        // Even though local is clean (synced=true), a plain download would discard
        // strokes that local uploaded in the interim. Merge instead.
        console.log(
          `[Sync:classify] note=${local.id} → stale-fork remote (remote.version=${remote.version} < local.version=${local.version}). Merging.`,
        );
        const fullLocal = await getFullNote(local);
        if (local.encrypted) {
          const merged = await attemptMergeEncrypted(
            fullLocal,
            remote,
            await mergeOptionsFor(local.id),
          );
          if (merged) {
            console.log(
              `[Sync:classify] note=${local.id} → stale-fork encrypted merge succeeded, uploading merged`,
            );
            notesToUpload.push({ ...merged, lastSyncedEtag: remote._currentFileEtag });
            await saveNote({ ...merged, synced: false });
            mergedNoteIds.push(local.id);
          } else {
            // Undecryptable: previous behaviour, local wins.
            notesToUpload.push({ ...fullLocal, lastSyncedEtag: remote._currentFileEtag });
          }
        } else {
          const merged = attemptMerge(fullLocal, remote, await mergeOptionsFor(local.id));
          if (merged) {
            console.log(
              `[Sync:classify] note=${local.id} → stale-fork merge succeeded, uploading merged`,
            );
            notesToUpload.push({ ...merged, lastSyncedEtag: remote._currentFileEtag });
            await saveNote({ ...merged, synced: false });
            mergedNoteIds.push(local.id);
          } else {
            console.log(
              `[Sync:classify] note=${local.id} → stale-fork merge failed, adding to conflicts`,
            );
            conflicts.notes.push({ local: fullLocal, remote });
          }
        }
      } else {
        notesToDownload.push(remote);
      }
    }
  }

  // Check which remote notes should be downloaded
  for (const remote of remoteData.notes) {
    if (!localNoteMap.has(remote.id)) {
      notesToDownload.push(remote);
    }
  }
  finishSyncPhase();

  // Step 4: Upload only what needs to be uploaded
  startSyncPhase("uploading", notebooksToUpload.length + notesToUpload.length);
  const uploadResults = {
    notebooks: await syncNotebooks(notebooksToUpload, { rules, provider }),
    notes: await syncNotes(notesToUpload, { rules, provider }),
  };
  finishSyncPhase();

  // Step 4b: Heal media for legacy notes that have pdf-page items but no pdfSource.
  // These notes predate pdfSource tracking and were synced before media upload existed,
  // so their PDF blobs were never uploaded. syncNoteMedia is idempotent (skips existing files).
  // Note: localNotes stubs have metadata-only media (no fileId). We filter by type presence,
  // then load the full note to get fileIds before calling syncNoteMedia.
  const uploadedNoteIds = new Set(notesToUpload.map((n) => n.id));
  const legacyPdfStubs = (rules.repairTree ? localNotes : []).filter(
    (n) =>
      !n.deleted &&
      !n.purged &&
      !uploadedNoteIds.has(n.id) &&
      !n.pdfSource &&
      Array.isArray(n.media) &&
      n.media.some((m) => m.type === "pdf-page"),
  );
  if (legacyPdfStubs.length > 0) {
    console.log(`[Sync] Healing media for ${legacyPdfStubs.length} legacy PDF note(s)`);
    for (const stub of legacyPdfStubs) {
      const fullNote = await getFullNote(stub);
      const decryptedNote = await decryptNoteLocally(fullNote);
      // Only proceed if the full note actually has pdf-page items with fileIds
      const pdfPageItem = decryptedNote.media?.find((m) => m.type === "pdf-page" && m.fileId);
      if (!pdfPageItem) continue;
      await syncNoteMedia(decryptedNote, { provider });
      // Patch pdfSource so this note is treated correctly going forward.
      // Save without marking synced=false to avoid re-uploading the JSON.
      if (!fullNote.pdfSource) {
        await saveNote({ ...fullNote, pdfSource: pdfPageItem.fileId });
      }
    }
  }

  console.log("Full sync completed:", {
    uploaded: {
      notebooks: uploadResults.notebooks.uploaded,
      notes: uploadResults.notes.uploaded,
    },
    downloaded: {
      notebooks: notebooksToDownload.length,
      notes: notesToDownload.length,
    },
  });

  return {
    uploaded: uploadResults,
    downloaded: {
      notebooks: notebooksToDownload,
      notes: notesToDownload,
    },
    noteEtagsToUpdate,
    mergedNoteIds,
    conflicts,
    notebooksToUpload,
    notesToUpload,
    notebooksToDelete,
    notesToDelete,
    strandedNoteIds: [...stranded],
  };
}

/**
 * Sync one notebook shared with this user, in isolation from the own tree
 * and from every other share.
 *
 * @param {Object} notebook - the local record (carries the granted permissions)
 * @param {Array} notes - the notebook's local note metadata
 * @returns {Promise<Object>} a fullSync result; `rootMissing: true` and nothing else
 *   when the notebook's folder is gone, so the caller can run the share-gone check
 */
export async function syncSharedNotebook(notebook, notes) {
  const shared = { notebookId: notebook.id, canEdit: canEdit(notebook) };
  try {
    return await fullSync([notebook], notes, { shared });
  } catch (error) {
    if (error instanceof SharedRootMissingError) {
      console.warn(`[Sync] ${error.message}`);
      return { ...EMPTY_SYNC_RESULT(), rootMissing: true };
    }
    throw error;
  }
}

/** The result of a pass that did nothing, in the shape fullSync returns. */
const EMPTY_SYNC_RESULT = () => ({
  uploaded: {
    notebooks: { uploaded: 0, failed: 0, errors: [], uploadedIds: [], metadata: {} },
    notes: { uploaded: 0, failed: 0, errors: [], uploadedIds: [], metadata: {} },
  },
  downloaded: { notebooks: [], notes: [] },
  noteEtagsToUpdate: [],
  mergedNoteIds: [],
  conflicts: { notebooks: [], notes: [] },
  notebooksToUpload: [],
  notesToUpload: [],
  notebooksToDelete: [],
  notesToDelete: [],
  strandedNoteIds: [],
});

/**
 * Delete remote notebook (marks in tombstone, doesn't actually delete folder yet)
 */
export async function deleteRemoteNotebook(notebookId, provider = getProvider()) {
  await requireAuthenticated(provider);

  try {
    // Delete the notebook folder recursively
    // This removes the notebook metadata, all notes, and media within it
    const notebookFolder = getNotebookFolder(notebookId);

    console.log(`[Sync] Deleting remote notebook folder: ${notebookFolder}`);
    // deleteFile uses WebDAV DELETE which works on folders
    await deleteFile(notebookFolder, provider);

    return true;
  } catch (error) {
    console.error(`Failed to delete remote notebook ${notebookId}:`, error);
    return false;
  }
}

/**
 * Delete remote note (marks in tombstone and deletes file)
 */
export async function deleteRemoteNote(noteId, notebookId, provider = getProvider()) {
  await requireAuthenticated(provider);

  try {
    // Get paths
    const notePath = getNotePath(noteId, notebookId);
    const mediaFolder = getNoteMediaFolder(noteId, notebookId);
    const tombstonePath = notebookId
      ? getNotebookTombstonePath(notebookId)
      : getQuickNotesTombstonePath();

    // Add to tombstone (etag-protected read-modify-write)
    await updateRemoteTombstone(
      tombstonePath,
      (tombstone) => {
        addNoteTombstone(tombstone, noteId);
      },
      provider,
    );

    // Delete the actual note file
    await deleteFile(notePath, provider);

    // Delete the media folder if it exists
    // deleteFile (WebDAV DELETE) works on folders too
    await deleteFile(mediaFolder, provider).catch(() => {}); // Ignore if folder doesn't exist

    console.log(`[Sync] Deleted remote note ${noteId} and media`);
    return true;
  } catch (error) {
    console.error(`Failed to delete remote note ${noteId}:`, error);
    return false;
  }
}

/**
 * Upload tombstone file for a notebook
 */
export async function uploadTombstone(notebookId, tombstone) {
  const provider = getProvider();
  await requireAuthenticated(provider);

  const path = notebookId ? getNotebookTombstonePath(notebookId) : getQuickNotesTombstonePath();

  // Clean up old tombstones before uploading
  const cleaned = cleanupOldTombstones(tombstone);

  const content = JSON.stringify(cleaned, null, 2);
  await uploadFile(path, content, null, null, { provider });

  return true;
}

/**
 * Download tombstone file for a notebook
 */
export async function downloadTombstone(notebookId) {
  const provider = getProvider();
  await requireAuthenticated(provider);

  const path = notebookId ? getNotebookTombstonePath(notebookId) : getQuickNotesTombstonePath();

  const { content } = await downloadFile(path, false, provider);

  if (!content) {
    return createEmptyTombstone();
  }

  return JSON.parse(content);
}

/**
 * Migrate from flat structure (v1) to hierarchical structure (v2)
 * Downloads all files from flat structure and re-uploads in hierarchical structure
 */
export async function migrateToHierarchical() {
  const provider = getProvider();
  await requireAuthenticated(provider);

  console.log("Starting migration from flat to hierarchical structure...");

  try {
    // Step 1: Download all files from flat structure
    const legacyFiles = await listFilesWith(provider, ROOT_FOLDER);

    const notebooks = [];
    const notes = [];

    for (const file of legacyFiles) {
      try {
        if (file.name.startsWith("notebook_") && file.name.endsWith(".json")) {
          const notebookId = file.name.replace("notebook_", "").replace(".json", "");
          const path = getLegacyNotebookPath(notebookId);
          const { content } = await downloadFile(path, false, provider);

          if (content) {
            notebooks.push(JSON.parse(content));
          }
        } else if (file.name.startsWith("note_") && file.name.endsWith(".json")) {
          const noteId = file.name.replace("note_", "").replace(".json", "");
          const path = getLegacyNotePath(noteId);
          const { content } = await downloadFile(path, false, provider);

          if (content) {
            notes.push(JSON.parse(content));
          }
        }
      } catch (error) {
        console.error(`Failed to download legacy file ${file.name}:`, error);
      }
    }

    console.log(`Found ${notebooks.length} notebooks and ${notes.length} notes in flat structure`);

    // Step 2: Create hierarchical structure
    await ensureHierarchicalStructure(provider);

    // Step 3: Upload notebooks to hierarchical structure
    console.log("Uploading notebooks to hierarchical structure...");
    await syncNotebooks(notebooks, { provider });

    // Step 4: Upload notes to hierarchical structure
    console.log("Uploading notes to hierarchical structure...");
    await syncNotes(notes, { provider });

    // Step 5: Optionally delete old flat files (commented out for safety)
    // for (const file of legacyFiles) {
    //   if (file.name.startsWith("notebook_") || file.name.startsWith("note_")) {
    //     await deleteFile(`${ROOT_FOLDER}/${file.name}`);
    //   }
    // }

    console.log("Migration completed successfully!");
    console.log(
      "Note: Old flat files have been kept for safety. You can manually delete them later.",
    );

    return {
      success: true,
      migratedNotebooks: notebooks.length,
      migratedNotes: notes.length,
    };
  } catch (error) {
    console.error("Migration failed:", error);
    throw error;
  }
}

/**
 * Check if migration is needed by detecting flat structure files
 * Also checks local storage version to avoid re-migration
 */
export async function needsMigration() {
  const provider = getProvider();
  if (!(await isAuthenticated(provider))) {
    return false;
  }

  try {
    // Import here to avoid circular dependency
    const { getStorageVersion } = await import("./storage.js");
    const localVersion = await getStorageVersion();

    // If local storage is already v2, no migration needed
    if (localVersion >= STORAGE_VERSION) {
      return false;
    }

    const files = await listFilesWith(provider, ROOT_FOLDER);

    // Check if any flat structure files exist
    const hasLegacyFiles = files.some(
      (f) =>
        (f.name.startsWith("notebook_") || f.name.startsWith("note_")) && f.name.endsWith(".json"),
    );

    // Check if hierarchical structure exists
    const hasHierarchical = files.some((f) => f.name === "notebooks" || f.name === "quickNotes");

    // Migration needed if we have legacy files but no hierarchical structure
    return hasLegacyFiles && !hasHierarchical;
  } catch (error) {
    console.error("Failed to check migration status:", error);
    return false;
  }
}

/**
 * Clean up legacy flat structure files after successful migration
 * Only call this after confirming migration was successful
 */
export async function cleanupLegacyFiles() {
  const provider = getProvider();
  await requireAuthenticated(provider);

  console.log("Cleaning up legacy flat structure files...");

  try {
    const files = await listFilesWith(provider, ROOT_FOLDER);
    let deletedCount = 0;

    for (const file of files) {
      try {
        if (
          (file.name.startsWith("notebook_") || file.name.startsWith("note_")) &&
          file.name.endsWith(".json")
        ) {
          const path = `${ROOT_FOLDER}/${file.name}`;
          await deleteFile(path, provider);
          deletedCount++;
          console.log(`Deleted legacy file: ${file.name}`);
        }
      } catch (error) {
        console.error(`Failed to delete legacy file ${file.name}:`, error);
      }
    }

    console.log(`Cleanup complete! Deleted ${deletedCount} legacy files.`);

    return {
      success: true,
      deletedCount,
    };
  } catch (error) {
    console.error("Cleanup failed:", error);
    throw error;
  }
}
