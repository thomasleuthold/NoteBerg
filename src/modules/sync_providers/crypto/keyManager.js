/**
 * The encryption key of one provider's folder: who has it, and how a device gets it.
 *
 *  - The first device chooses a passphrase (setUp). It leaves a key check next to
 *    the data (KEYCHECK_PATH, unencrypted: it holds neither passphrase nor key).
 *  - Every other device enters the same passphrase (join) and proves it against the
 *    key check.
 *  - The derived key, not the passphrase, is kept in the OS keystore, so the
 *    passphrase is asked for once per device. There is no recovery: a forgotten
 *    passphrase means the data cannot be read.
 */

import {
  CryptoError,
  createKeyCheck,
  exportKey,
  importKey,
  keyMatchesKeyCheck,
  verifyPassphrase,
} from "./syncCrypto.js";

/** Where the key check lies, in the app's own folder. The wrapper hides it from the engine. */
export const KEYCHECK_PATH = "/NoteBerg/_keycheck.json";

/**
 * Where the choice "not encrypted" lies. It is the counterpart of the key check: a
 * folder has exactly one of the two, and every device follows it. Like the key
 * check it holds no secret, and the wrappers hide it from the engine.
 */
export const PLAIN_MARKER_PATH = "/NoteBerg/_plain.json";

const HIDDEN_META_PATHS = new Set([KEYCHECK_PATH.toLowerCase(), PLAIN_MARKER_PATH.toLowerCase()]);

/** Keep internal metadata marker files out of engine listings (case-insensitive). */
export function filterVisibleItems(items) {
  return items.filter((item) => !HIDDEN_META_PATHS.has(item.path?.toLowerCase()));
}

/**
 * @param {object} options
 * @param {string} options.providerId
 * @param {import("../SyncProvider.js").SyncProvider} options.rawProvider  the provider WITHOUT the encryption wrapper
 * @param {{ get, save, remove }} options.secrets  chunked secrets over the keystore
 * @param {number} [options.iterations]  PBKDF2 rounds for a new set-up (default: the library's)
 */
export function createKeyManager({ providerId, rawProvider, secrets, iterations }) {
  const storageKey = `sync_key_${providerId}`;
  let cached = null;

  async function remoteKeyCheck() {
    const { content } = await rawProvider.read(KEYCHECK_PATH);
    if (content === null) return null;
    try {
      return JSON.parse(content);
    } catch {
      throw new CryptoError("unsupported", "The key check in the folder cannot be read");
    }
  }

  async function plainMarker() {
    const { content } = await rawProvider.read(PLAIN_MARKER_PATH);
    return content !== null;
  }

  async function saveKey(key) {
    await secrets.save(storageKey, await exportKey(key));
    cached = key;
  }

  return {
    /** The key of this device, or null while the passphrase has not been entered. */
    async getKey() {
      if (cached) return cached;
      const stored = await secrets.get(storageKey);
      if (!stored) return null;
      cached = await importKey(stored);
      return cached;
    },

    async hasKey() {
      return Boolean(await this.getKey());
    },

    /**
     * What is the situation? Asks the folder, so it can fail with the network.
     * @returns {Promise<{ local: boolean, remote: "present"|"plain"|"absent", remoteHasData: boolean }>}
     *   present: the folder is encrypted (a key check). plain: its owner chose no encryption.
     */
    async inspect() {
      const local = Boolean(await secrets.get(storageKey));
      if (await remoteKeyCheck()) return { local, remote: "present", remoteHasData: true };
      if (await plainMarker()) return { local, remote: "plain", remoteHasData: true };
      const folders = await rawProvider.listFolders("/NoteBerg");
      return { local, remote: "absent", remoteHasData: folders.length > 0 };
    },

    /**
     * First device: choose the passphrase for this folder.
     * @throws {CryptoError} already_set_up (a key check exists, or another device was first) | folder_not_empty
     */
    async setUp(passphrase) {
      if ((await remoteKeyCheck()) || (await plainMarker())) {
        throw new CryptoError(
          "already_set_up",
          "This folder is already protected with a passphrase",
        );
      }
      if ((await rawProvider.listFolders("/NoteBerg")).length > 0) {
        throw new CryptoError(
          "folder_not_empty",
          "The folder already holds data that was not written with a passphrase",
        );
      }
      const { keycheck, key } = await createKeyCheck(passphrase, { iterations });
      try {
        await rawProvider.write(KEYCHECK_PATH, JSON.stringify(keycheck), { requireAbsent: true });
      } catch (error) {
        if (error?.status === 412) {
          throw new CryptoError("already_set_up", "Another device set the passphrase first");
        }
        throw error;
      }
      // Another device may have chosen "not encrypted" at the same moment: then neither choice stands
      if (await plainMarker()) {
        await rawProvider.remove(KEYCHECK_PATH);
        throw new CryptoError(
          "already_set_up",
          "Another device set up the folder at the same time",
        );
      }
      await saveKey(key);
    },

    /**
     * First device: the folder is to hold the notes as they are, not encrypted. The
     * choice is left in the folder, so every other device follows it.
     * @throws {CryptoError} already_set_up (the folder was already given a mode) | folder_not_empty
     */
    async setUpPlain() {
      if ((await remoteKeyCheck()) || (await plainMarker())) {
        throw new CryptoError("already_set_up", "This folder was already set up");
      }
      if ((await rawProvider.listFolders("/NoteBerg")).length > 0) {
        throw new CryptoError(
          "folder_not_empty",
          "The folder already holds data that was not written with a passphrase",
        );
      }
      try {
        await rawProvider.write(
          PLAIN_MARKER_PATH,
          JSON.stringify({ format: "plain", version: 1 }),
          {
            requireAbsent: true,
          },
        );
      } catch (error) {
        if (error?.status === 412) {
          throw new CryptoError("already_set_up", "Another device set up the folder first");
        }
        throw error;
      }
      // Another device may have chosen a passphrase at the same moment: then neither choice stands
      if (await remoteKeyCheck()) {
        await rawProvider.remove(PLAIN_MARKER_PATH);
        throw new CryptoError(
          "already_set_up",
          "Another device set up the folder at the same time",
        );
      }
    },

    /**
     * Another device: follow the folder's choice of not encrypting.
     * @throws {CryptoError} not_plain (the folder is encrypted, or has no choice yet)
     */
    async joinPlain() {
      if ((await remoteKeyCheck()) || !(await plainMarker())) {
        throw new CryptoError("not_plain", "This folder is not set up without encryption");
      }
    },

    /**
     * Is the folder still the unencrypted one this device follows? Asks the folder.
     * @returns {Promise<"ok"|"no_marker"|"encrypted">}
     */
    async verifyPlain() {
      if (await remoteKeyCheck()) return "encrypted";
      return (await plainMarker()) ? "ok" : "no_marker";
    },

    /**
     * Another device: enter the passphrase the folder already has.
     * @throws {CryptoError} no_keycheck | wrong_passphrase | unsupported
     */
    async join(passphrase) {
      const keycheck = await remoteKeyCheck();
      if (!keycheck) {
        throw new CryptoError(
          "no_keycheck",
          "This folder has no passphrase yet: set one up instead",
        );
      }
      await saveKey(await verifyPassphrase(passphrase, keycheck));
    },

    /**
     * Is the key of this device still the folder's? Asks the folder.
     * @returns {Promise<"ok"|"no_key"|"no_keycheck"|"mismatch">}
     */
    async verifyLocalKey() {
      const key = await this.getKey();
      if (!key) return "no_key";
      const keycheck = await remoteKeyCheck();
      if (!keycheck) return "no_keycheck";
      return (await keyMatchesKeyCheck(key, keycheck)) ? "ok" : "mismatch";
    },

    /** Remove the key from this device. The folder is left as it is. */
    async forget() {
      cached = null;
      await secrets.remove(storageKey);
    },
  };
}
