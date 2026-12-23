/**
 * Wraps a SyncProvider so that everything it stores is encrypted (syncCrypto.js).
 *
 * It sits between the engine and the provider, so the engine neither knows nor
 * cares, and every provider that must not read the data gets it the same way. File
 * names, folders and etags are the provider's own and pass through: the server
 * can see that files exist and how big they are, not what is in them.
 *
 * Each file is encrypted under its path (syncPathContext): content the server moves
 * to another path does not decrypt there. An older version of the same file does
 * (see syncCrypto.js).
 *
 * Without a key nothing is sent or read (`key_missing`), and the provider counts
 * as signed out, so sync waits until the passphrase has been entered.
 */

import { wrapProvider } from "../SyncProvider.js";
import { filterVisibleItems } from "./keyManager.js";
import {
  CryptoError,
  DEFAULT_CHUNK_SIZE,
  decryptBlob,
  encryptBlob,
  syncPathContext,
} from "./syncCrypto.js";

/**
 * @param {import("../SyncProvider.js").SyncProvider} inner
 * @param {object} options
 * @param {() => Promise<CryptoKey|null>} options.getKey
 * @param {number} [options.chunkSize]  encryption chunk size (default 1 MiB)
 * @returns {import("../SyncProvider.js").SyncProvider & { encrypted: true }}
 */
export function withEncryption(inner, { getKey, chunkSize = DEFAULT_CHUNK_SIZE }) {
  async function requireKey() {
    const key = await getKey();
    if (!key) throw new CryptoError("key_missing", "Enter the passphrase of this folder");
    return key;
  }

  return wrapProvider(inner, {
    encrypted: true,

    async isAuthenticated() {
      return (await inner.isAuthenticated()) && Boolean(await getKey());
    },

    async read(path, { binary = false, reserve = null } = {}) {
      const key = await requireKey();
      // Always read the bytes: decryption works on them, text is made afterwards.
      // Only a binary read reserves memory; reserve 2x bytes because ciphertext
      // and decrypted output coexist while decryptBlob runs.
      const scaledReserve = binary && reserve ? (bytes) => reserve(bytes * 2) : null;
      const result = await inner.read(path, { binary: true, reserve: scaledReserve });
      if (result.content === null) return result;
      try {
        const plain = await decryptBlob(key, result.content, { context: syncPathContext(path) });
        return { ...result, content: binary ? plain : await plain.text() };
      } catch (error) {
        result.releaseBudget?.();
        throw error;
      }
    },

    async write(path, content, options) {
      const key = await requireKey();
      const blob =
        typeof Blob !== "undefined" && content instanceof Blob ? content : new Blob([content]);
      const sealed = await encryptBlob(key, blob, { chunkSize, context: syncPathContext(path) });
      return inner.write(path, sealed, options);
    },

    async remove(path) {
      await requireKey();
      return inner.remove(path);
    },
    async mkdir(path) {
      await requireKey();
      return inner.mkdir(path);
    },
    async etagOf(path) {
      await requireKey();
      return inner.etagOf(path);
    },

    async list(path, options) {
      await requireKey();
      return filterVisibleItems(await inner.list(path, options));
    },
    async listFolders(path) {
      await requireKey();
      return inner.listFolders(path);
    },
    async listTree(root, options) {
      await requireKey();
      return filterVisibleItems(await inner.listTree(root, options));
    },
  });
}
