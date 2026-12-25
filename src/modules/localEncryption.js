/**
 * Local encryption as a whole: switching it on or off, and bringing everything
 * already stored on the device in line with the setting.
 *
 * New data follows the setting by itself (storage.js, StorageWorker.js). What was
 * stored before is converted here, record by record, in the background. The
 * setting `local_encryption_applied` says for which state that was completed; as
 * long as it differs from the setting, the next start continues. Records already
 * in line are skipped, so an interrupted run costs nothing but the rest.
 */

import {
  autoUnlockFromKeyring,
  clearMasterPassword,
  isAppUnlocked,
  isMasterPasswordSet,
} from "./masterPassword.js";
import { clearPdfText } from "./search/pdfText.js";
import { holdPdfTextIndexer } from "./search/pdfTextIndexer.js";
import {
  convertFileEncryption,
  convertNotebookEncryption,
  convertNoteEncryption,
  deleteUnreadableFiles,
  getRecognitionJobs,
  getSetting,
  isLocalEncryptionEnabled,
  listStoredFileIds,
  listStoredNotebookIds,
  listStoredNoteIds,
  saveRecognitionJob,
  setSetting,
} from "./storage.js";

const APPLIED_SETTING = "local_encryption_applied";

let running = null;

/**
 * Bring what is stored in line with the setting, if that was not completed yet.
 * Calls while it runs join the run.
 * @returns {Promise<boolean>} whether everything is in line now
 */
export function applyLocalEncryption() {
  running ??= convertUntilDone().finally(() => {
    running = null;
  });
  return running;
}

async function convertUntilDone() {
  for (;;) {
    const enabled = await isLocalEncryptionEnabled();
    if ((await getSetting(APPLIED_SETTING)) === enabled) return true;
    const needsKey = enabled || (await isMasterPasswordSet());
    if (needsKey) {
      if (!isAppUnlocked() && !(await autoUnlockFromKeyring())) return false;
      const failures = await convertEverything();
      // Switched again meanwhile: what was converted first is in the wrong form
      if ((await isLocalEncryptionEnabled()) !== enabled) continue;
      if (failures > 0) return false;
    }
    await setSetting(APPLIED_SETTING, enabled);
    return true;
  }
}

async function convertEverything() {
  let failures = 0;
  const attempt = async (what, convert) => {
    try {
      if ((await convert()) === "unreadable")
        console.warn(`[LocalEncryption] ${what} was encrypted with another key, left as it is`);
    } catch (error) {
      failures++;
      console.warn(`[LocalEncryption] Could not convert ${what}:`, error);
    }
  };
  // Reading PDFs meanwhile would double the memory needed
  const release = holdPdfTextIndexer();
  try {
    for (const id of await listStoredNoteIds())
      await attempt(`note ${id}`, () => convertNoteEncryption(id));
    for (const id of await listStoredNotebookIds())
      await attempt(`notebook ${id}`, () => convertNotebookEncryption(id));
    for (const job of await getRecognitionJobs())
      await attempt(`recognition job ${job.id}`, () => saveRecognitionJob(job));
    await attempt("the MCP access log", async () => {
      // Loaded here: the log belongs to the desktop app's MCP server
      const { convertAuditLogEncryption } = await import("./mcpAuditLog.js");
      const { unreadable } = await convertAuditLogEncryption();
      return unreadable > 0 ? "unreadable" : "converted";
    });
    for (const id of await listStoredFileIds())
      await attempt(`file ${id}`, () => convertFileEncryption(id));
  } finally {
    release();
  }
  return failures;
}

/** The setting, marked as not applied yet first: a run switched back halfway must start over. */
async function switchSetting(enabled) {
  await setSetting(APPLIED_SETTING, null);
  await setSetting("encrypt_local_data", enabled);
}

/** Switch local encryption. Converting what is stored goes on in the background. */
export async function setLocalEncryption(enabled) {
  const release = holdPdfTextIndexer();
  try {
    await switchSetting(enabled);
    await clearPdfText(); // stored in the old form, and quickly read again
  } finally {
    release();
  }
  applyLocalEncryption().catch((error) =>
    console.warn("[LocalEncryption] Converting stored data failed:", error),
  );
}

/**
 * Forget the master password and switch encryption off. The key is gone
 * afterwards, so everything it can still open is decrypted first.
 * @throws when that failed (disk full): the password is kept then
 */
export async function resetMasterPassword() {
  const wasEnabled = await isLocalEncryptionEnabled();
  if (isAppUnlocked() || (await autoUnlockFromKeyring())) {
    await switchSetting(false);
    if (!(await applyLocalEncryption())) {
      await switchSetting(wasEnabled);
      throw new Error("Not all data could be decrypted");
    }
  }
  await clearMasterPassword();
  await setSetting(APPLIED_SETTING, false);
  await clearPdfText();
  await deleteUnreadableFiles();
}
