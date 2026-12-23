/**
 * The part of a cloud account (OneDrive, Google Drive) that does not depend on
 * which cloud it is: the provider the engine syncs with (wrapped in encryption
 * or not, as the folder's first device chose), sign-in and sign-out, the
 * passphrase, the connection test.
 *
 * What differs per cloud is passed in: the raw provider, the token store, the
 * OAuth session (`auth`), the "is the sign-in still good" check, the name the
 * messages use. `createOneDriveService` is the first user; it adds the app
 * registration settings that only Microsoft has.
 */

import { withEncryption } from "./crypto/encryptedProvider.js";
import { createKeyManager } from "./crypto/keyManager.js";
import { withPlainFolder } from "./crypto/plainProvider.js";
import { CryptoError } from "./crypto/syncCrypto.js";
import { wrapProvider } from "./SyncProvider.js";

/**
 * @param {object} deps
 * @param {string} deps.providerId  "onedrive", "googledrive": the key manager's provider id
 * @param {string} deps.displayName  how messages name the cloud, e.g. "OneDrive"
 * @param {string} deps.modeKey  storage key of this device's "encrypted" or "plain" mode
 * @param {import("./SyncProvider.js").SyncProvider} deps.rawProvider
 * @param {ReturnType<import("./oauth/tokenStore.js").createTokenStore>} deps.tokenStore
 * @param {{ get, save, remove }} deps.secrets  the (chunked) keystore
 * @param {{ getItem, setItem, removeItem }} deps.storage  small non-secret settings
 * @param {() => {signIn: Function, resumeSignIn: Function}} deps.auth
 *   the OAuth session; looked up at every use, so a changed registration applies at the next sign-in
 * @param {{ remove: Function }} deps.pendingStore  the started-but-unfinished sign-in
 * @param {(o: {platform: string}) => Promise<{redirectUri: string, wait: Function, cancel?: Function}>} deps.createReceiver
 * @param {(url: string) => Promise<void>} deps.openBrowser
 * @param {() => Promise<unknown>} deps.checkSignIn  asks the cloud whether the sign-in still works
 * @param {"desktop"|"android"} [deps.platform]
 * @param {number} [deps.iterations]  PBKDF2 rounds for a new passphrase
 */
export function createCloudService({
  providerId,
  displayName,
  modeKey,
  rawProvider,
  tokenStore,
  secrets,
  storage,
  auth,
  pendingStore,
  createReceiver,
  openBrowser,
  checkSignIn,
  platform = "desktop",
  iterations,
}) {
  const keyManager = createKeyManager({ providerId, rawProvider, secrets, iterations });
  const encryptedProvider = withEncryption(rawProvider, { getKey: () => keyManager.getKey() });
  const plainProvider = withPlainFolder(rawProvider);

  // The folder is either encrypted or not, as its first device chose; this device
  // remembers which. A device without a choice (or with an older set-up, which
  // always was encrypted) goes through the encryption wrapper, which stays closed
  // until the passphrase has been entered.
  const localMode = () => (storage.getItem(modeKey) === "plain" ? "plain" : "encrypted");
  const setLocalMode = (mode) => storage.setItem(modeKey, mode);
  const current = () => (localMode() === "plain" ? plainProvider : encryptedProvider);

  /** Forget this account on this device: session, passphrase key, folder mode and the pending sign-in. */
  async function signOut() {
    await tokenStore.signOut();
    await keyManager.forget();
    storage.removeItem(modeKey);
    await pendingStore.clear();
  }

  /**
   * Is the folder still the one this device set up, before anything is synced? A folder
   * deleted on the service (a reset) loses its key check or marker with it, and a folder
   * that two devices set up at once may keep the other one's key check. Syncing on would
   * upload everything again under a key no new device can join, or under the wrong key.
   * So the stale choice is forgotten here (the key, the mode; not the sign-in): sync waits
   * until the passphrase screen has been gone through again, and this sync fails saying so.
   * One small read per sync. Fails as the network does; a failure is not a verdict.
   * @throws {CryptoError} folder_changed
   */
  async function verifyFolder() {
    let reason = null;
    if (localMode() === "plain") {
      const verdict = await keyManager.verifyPlain();
      if (verdict === "encrypted") reason = "is now protected with a passphrase";
      else if (verdict === "no_marker") reason = "was reset";
    } else {
      const verdict = await keyManager.verifyLocalKey();
      // no_key: nothing to compare; the encryption wrapper already keeps sync closed
      if (verdict === "no_keycheck") reason = "was reset";
      else if (verdict === "mismatch") reason = "was set up with another passphrase";
    }
    if (!reason) return;
    await keyManager.forget();
    storage.removeItem(modeKey);
    throw new CryptoError(
      "folder_changed",
      `The sync folder ${reason}. Set up sync for it again in the settings.`,
    );
  }

  // What the engine syncs with: the right one of the two, looked up at every call.
  // "Disconnect sync" in the app means all of that, not only the session.
  const provider = wrapProvider(current, {
    id: rawProvider.id,
    capabilities: { ...rawProvider.capabilities },
    disconnect: signOut,
    verifyFolder,
  });
  // Whether the folder is encrypted follows the mode at each look (a spread would freeze it)
  Object.defineProperty(provider, "encrypted", {
    enumerable: true,
    get: () => current().encrypted,
  });

  let receiver = null;

  async function step(steps, id, run) {
    try {
      const detail = await run();
      steps.push({ id, ok: true, ...(detail ? { detail } : {}) });
      return null;
    } catch (error) {
      steps.push({ id, ok: false, detail: error?.message ?? String(error) });
      return error;
    }
  }

  return {
    /** The provider the engine syncs with: the cloud, encrypted unless the folder was set up without. */
    provider,

    async status() {
      return {
        signedIn: await tokenStore.isSignedIn(),
        needsReauth: await tokenStore.needsReauth(),
        account: await tokenStore.getAccount(),
        hasKey: await keyManager.hasKey(),
        plain: localMode() === "plain",
      };
    },

    /** Sign in through the browser. Resolves with the account. */
    async signIn() {
      receiver = await createReceiver({ platform });
      try {
        return await auth().signIn({ receiver, openBrowser });
      } finally {
        receiver = null;
      }
    },

    /** Stop waiting for the browser (the user gave up). */
    async cancelSignIn() {
      await receiver?.cancel?.();
    },

    /** The app was started by the sign-in redirect (Android): finish that sign-in. */
    resumeSignIn(redirectUrl) {
      return auth().resumeSignIn(redirectUrl);
    },

    signOut,

    // ─── the passphrase ──────────────────────────────────────────────────────
    /**
     * What the protection screen has to offer.
     * @returns {Promise<{mode: "ready"|"choose"|"join"|"joinPlain"|"blocked"|"unknown", message?: string}>}
     *   choose: first device, the user decides between encrypting and not. join: the folder is
     *   encrypted, enter its passphrase. joinPlain: the folder was set up unencrypted, follow it.
     *   blocked: the folder holds data from before any choice. unknown: the cloud could not be asked.
     */
    async encryptionState() {
      if ((await keyManager.hasKey()) || localMode() === "plain") return { mode: "ready" };
      try {
        const info = await keyManager.inspect();
        if (info.remote === "present") return { mode: "join" };
        if (info.remote === "plain") return { mode: "joinPlain" };
        return { mode: info.remoteHasData ? "blocked" : "choose" };
      } catch (error) {
        return { mode: "unknown", message: error?.message ?? String(error) };
      }
    },
    async setUpEncryption(passphrase) {
      await keyManager.setUp(passphrase);
      setLocalMode("encrypted");
    },
    async joinEncryption(passphrase) {
      await keyManager.join(passphrase);
      setLocalMode("encrypted");
    },
    /** First device: keep the notes in the cloud as they are, not encrypted. */
    async setUpPlain() {
      await keyManager.setUpPlain();
      setLocalMode("plain");
    },
    /** Another device: follow the folder's choice of not encrypting. */
    async joinPlain() {
      await keyManager.joinPlain();
      setLocalMode("plain");
    },

    // ─── the connection test ─────────────────────────────────────────────────
    /**
     * Is everything in order: signed in, the cloud reachable, the folder readable, the key the folder's?
     * Stops at the first step that fails, since the later ones depend on it.
     * @returns {Promise<{success: boolean, steps: {id: string, ok: boolean, detail?: string}[], error?: string, account?: object}>}
     */
    async testConnection() {
      const steps = [];
      const account = await tokenStore.getAccount();
      const finish = (error) => ({
        success: !error,
        steps,
        ...(error ? { error: error.message ?? String(error) } : {}),
        ...(account ? { account } : {}),
      });

      if (!(await tokenStore.isSignedIn())) {
        const expired = await tokenStore.needsReauth();
        const message = expired
          ? "Sign in again: the sign-in has expired"
          : `Not signed in to ${displayName}`;
        steps.push({ id: "signin", ok: false, detail: message });
        return finish(new Error(message));
      }

      // Ask the cloud. A sign-in that is no longer valid is a sign-in problem; anything
      // else (no network, a server error) is a problem of reaching it.
      try {
        await checkSignIn();
      } catch (failure) {
        if (failure?.code === "reauth_required") {
          steps.push({ id: "signin", ok: false, detail: failure.message });
        } else {
          steps.push({ id: "signin", ok: true });
          steps.push({ id: "reach", ok: false, detail: failure?.message ?? String(failure) });
        }
        return finish(failure);
      }
      steps.push({ id: "signin", ok: true }, { id: "reach", ok: true });

      let error = null;
      error = await step(steps, "folder", () => rawProvider.list("/NoteBerg"));
      if (error) return finish(error);
      error = await step(steps, "encryption", async () => {
        if (localMode() === "plain") {
          const verdict = await keyManager.verifyPlain();
          if (verdict === "ok") return null;
          throw new Error(
            verdict === "encrypted"
              ? "The folder is encrypted now, but this device is set up without encryption"
              : "The folder has no record of being set up without encryption (it was reset)",
          );
        }
        const verdict = await keyManager.verifyLocalKey();
        if (verdict === "ok") return null;
        const reasons = {
          no_key: "The passphrase has not been entered on this device",
          no_keycheck: "The folder has no passphrase check (it was reset)",
          mismatch: "The passphrase on this device is not the folder's",
        };
        throw new Error(reasons[verdict] ?? verdict);
      });
      return finish(error);
    },
  };
}
