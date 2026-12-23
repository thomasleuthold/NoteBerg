/**
 * How every page operation runs (pdf_pages_design.md D9, D13, §4.3): refused for
 * a read-only note and while AI recognition works on the note. On a note that
 * syncs and while the server can be reached, the note is synced first (pull
 * and merge) and pushed right after. Offline, or when that sync fails, the
 * operation runs all the same (the app is offline first); the normal sync
 * pushes it later.
 *
 * The merge cannot yet combine two page lists changed at once (§9 R8): synced
 * around, the phase 0 spike measured no misplaced content, so the sync is done
 * whenever it can be.
 */

import { t } from "../../../i18n/index.js";
import { getJobs } from "../../../modules/recognition/recognitionQueue.js";
import { showAlertDialog } from "../../modals.js";

const _IS_NEXTCLOUD = import.meta.env.VITE_PLATFORM === "nextcloud";

/** Whether AI recognition is queued or running for the note (D9). */
export function recognitionBusy(noteId) {
  return getJobs().some(
    (job) => job.noteId === noteId && (job.state === "queued" || job.state === "running"),
  );
}

/**
 * Refuse now, with the message, what runPageOperation would refuse later:
 * asked before a file is picked or a dialog filled in, so the user does not do
 * that for nothing. runPageOperation asks again (recognition may start meanwhile).
 * @returns {Promise<boolean>} true when refused
 */
export async function refusedBeforeAsking(nc) {
  if (nc.readOnly || !nc.noteData) return true;
  if (!recognitionBusy(nc.noteId)) return false;
  await showAlertDialog(t("canvas.pages.refusedTitle"), t("canvas.pages.refusedRecognition"));
  return true;
}

const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/**
 * Native: the open note synced alone, forced (sharing off or not); what it
 * cannot handle goes through the notebook's full sync and is taken in.
 * @returns {Promise<boolean>} whether the note is now as the server has it
 */
async function syncNative(nc) {
  const { isAuthenticated } = await import("../../../modules/nextcloudSync.js");
  // A note that does not sync needs nothing
  if (!(await isAuthenticated())) return true;
  if (offline()) return false;
  if (!nc.strokeManager?.worker) return true;
  // What the editor holds goes to storage first: the sync reads it there
  await nc.strokeManager.forceSave?.();
  await nc._saveMediaChanges?.();
  nc.textEditorLayer?.forceSave?.();
  await nc._pendingTextSave;
  const once = async () => {
    try {
      return await nc._liveSyncOpenNote({ force: true });
    } catch (e) {
      console.warn("[Pages] Sync before a page operation failed:", e);
      return "failed";
    }
  };
  let outcome = await once();
  if (outcome === "deferred") {
    // Another sync was running: wait for it, then once more
    const { whenSyncIdle } = await import("../../../modules/sync.js");
    await whenSyncIdle();
    outcome = await once();
  }
  if (outcome === "full") {
    try {
      const { performSync } = await import("../../../modules/sync.js");
      await performSync({ silent: true, skipConflictResolution: true });
      await nc._takeInExternalChange?.();
    } catch (e) {
      console.warn("[Pages] Full sync before a page operation failed:", e);
      return false;
    }
    outcome = await once();
  }
  return outcome === "unchanged" || outcome === "synced" || outcome === "skipped";
}

/**
 * The Nextcloud app: the server's copy taken in now. A look that could not
 * tell (a server error, a note it cannot find) or could not take the change
 * in returns false: the operation still runs, best effort (D13), and the
 * normal sync reconciles it later.
 */
async function syncNextcloud(nc) {
  if (offline()) return false;
  try {
    // Our own saves first (the strokes' save waits for the note's writes): one
    // that met someone else's change merges it
    await nc.strokeManager?.forceSave?.();
    nc.textEditorLayer?.forceSave?.();
    await nc._pendingTextSave;
    let outcome = await nc._liveCheckNextcloud({ force: true });
    if (outcome === "deferred") {
      // A reconcile, or a merge by a save of ours, was under way: taken in, then once more
      await nc.liveText?.reconcile?.();
      if (nc.pendingLiveUpdate) {
        nc.pendingLiveUpdate = false;
        await nc.applyLiveUpdate?.();
      }
      outcome = await nc._liveCheckNextcloud({ force: true });
    }
    return outcome !== "deferred" && outcome !== "failed";
  } catch (e) {
    console.warn("[Pages] Reading the note before a page operation failed:", e);
    return false;
  }
}

/**
 * Pull and merge before a page operation, when it can be done (D13).
 * @returns {Promise<boolean>} whether the note is now as the server has it
 *   (false offline or on a failure: the operation runs all the same)
 */
export function syncBefore(nc) {
  return _IS_NEXTCLOUD ? syncNextcloud(nc) : syncNative(nc);
}

/** Push right after (D13); a failure is left to the normal sync. */
export async function syncAfter(nc) {
  try {
    await nc.strokeManager?.forceSave?.();
    // The operation started its media save (applyPageLayout): waited for, not
    // run once more
    await nc._mediaSaveRunning;
    await nc._pendingTextSave;
    if (_IS_NEXTCLOUD) return;
    const { isAuthenticated } = await import("../../../modules/nextcloudSync.js");
    if (!(await isAuthenticated()) || offline()) return;
    await nc._liveSyncOpenNote({ force: true });
  } catch (e) {
    console.warn("[Pages] Push after a page operation failed (the next sync retries):", e);
  }
}

/**
 * Run a page operation under the rules above.
 * @template T
 * @param {object} nc - the NoteCanvas
 * @param {() => Promise<T>|T} operation
 * @returns {Promise<T|undefined>} its result; undefined when refused
 */
export async function runPageOperation(nc, operation) {
  if (nc.readOnly || !nc.noteData) return undefined;
  if (recognitionBusy(nc.noteId)) {
    await showAlertDialog(t("canvas.pages.refusedTitle"), t("canvas.pages.refusedRecognition"));
    return undefined;
  }
  if (nc._pageOperationRunning) return undefined;
  nc._pageOperationRunning = true;
  try {
    // Best effort: offline first, a page operation never waits for the server
    if (!(await syncBefore(nc))) {
      console.info("[Pages] Not synced before the page operation (offline or failed): run locally");
    }
    if (!nc.noteData || nc.readOnly) return undefined; // closed, or made read-only meanwhile
    const result = await operation();
    await syncAfter(nc);
    return result;
  } finally {
    nc._pageOperationRunning = false;
  }
}

/**
 * A short message over the canvas that goes by itself (§4.4: no confirmation
 * before, a result after).
 * @param {HTMLElement|null} container
 * @param {string} text
 */
export function showPageNotice(container, text) {
  if (!container || !text) return;
  container.querySelector(".note-canvas__page-notice")?.remove();
  const notice = document.createElement("div");
  notice.className = "note-canvas__page-notice";
  notice.setAttribute("role", "status");
  notice.textContent = text;
  container.appendChild(notice);
  setTimeout(() => notice.remove(), 4000);
}
