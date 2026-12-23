/**
 * The provider of a folder whose owner chose NOT to encrypt: the notes are stored
 * as they are. The only thing it does is what the encryption wrapper does besides
 * encrypting: keep the folder's own files (key check, plain marker) away from the
 * engine, which must not take them for notes.
 */

import { wrapProvider } from "../SyncProvider.js";
import { filterVisibleItems } from "./keyManager.js";

/**
 * @param {import("../SyncProvider.js").SyncProvider} inner
 * @returns {import("../SyncProvider.js").SyncProvider & { encrypted: false }}
 */
export function withPlainFolder(inner) {
  return wrapProvider(inner, {
    encrypted: false,
    async list(path, options) {
      return filterVisibleItems(await inner.list(path, options));
    },
    async listTree(root, options) {
      return filterVisibleItems(await inner.listTree(root, options));
    },
  });
}
