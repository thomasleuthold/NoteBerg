/**
 * The contract between the sync engine and a remote store (Nextcloud, OneDrive).
 *
 * The engine thinks in PATHS, ETAGS and conditional writes. A provider that is
 * not path-based (an ID-addressed store) hides that behind this interface.
 * Paths are the engine's own: they start with "/NoteBerg/" and use "/" always.
 * Where the provider keeps that tree on the server is the provider's business.
 *
 * Requirements, in the order the engine relies on them (each one is a test in
 * __contract__/providerContract.js, written before any provider):
 *
 *  - An etag is an opaque string without quotes. The etag returned by `write`,
 *    by `read`, by `list`/`listTree` and by `etagOf` for the same version of a
 *    file is the SAME value. (If they differ the engine downloads forever.)
 *  - `write` with `ifMatch` succeeds only if the file still has that etag;
 *    otherwise it throws an Error whose `status` is 412 and changes nothing.
 *    `requireAbsent` succeeds only if the file does not exist (412 otherwise).
 *  - Reading, deleting and listing something that is not there is not an error.
 *  - Listings return files with `name`, full `path`, `etag`, `lastModified`.
 *
 * @typedef {Object} RemoteItem
 * @property {string} name
 * @property {string} path   full engine path, e.g. /NoteBerg/notebooks/x/notes/y.json
 * @property {boolean} isCollection
 * @property {number|null} lastModified   epoch ms, null when the server gives none
 * @property {string|undefined} etag      no quotes
 * @property {string|null|undefined} [ownerId]  Nextcloud sharing only
 *
 * @typedef {Object} Capabilities
 * @property {boolean} sharing           notebook sharing (OCS) is available
 * @property {boolean} liveSync          live sync of the open note is available
 * @property {boolean} conditionalWrite  `ifMatch` / `requireAbsent` are enforced by the server
 * @property {boolean} strongEtag        an unchanged file always reports the same etag
 * @property {boolean} mtimeControl      `write(..., {mtime})` sets the stored modification time
 * @property {boolean} deltaListing      the provider can list only what changed
 * @property {boolean} resumableUpload   large uploads can resume
 * @property {boolean} retriesTransient  the provider retries 429/5xx itself
 *
 * @typedef {Object} ReadResult
 * @property {string|Blob|null} content   null when the file does not exist
 * @property {string|null} etag
 * @property {() => void} [releaseBudget] present for a binary read that reserved
 *
 * @typedef {Object} SyncProvider
 * @property {string} id
 * @property {Capabilities} capabilities
 * @property {() => Promise<boolean>} isAuthenticated
 * @property {(path: string, options?: {binary?: boolean,
 *   reserve?: (bytes: number) => Promise<() => void>}) => Promise<ReadResult>} read
 *   `reserve` is called once, with the declared size, BEFORE a binary body is read.
 *   Its release function is returned as `releaseBudget`, and called by the
 *   provider itself if the read fails.
 * @property {(path: string, content: string|Blob, options?: {mtime?: number|string|Date,
 *   ifMatch?: string|null, requireAbsent?: boolean}) => Promise<string>} write
 *   Returns the new etag. Creates missing parent folders.
 * @property {(path: string) => Promise<true>} remove  file or folder, children included
 * @property {(path: string) => Promise<true>} mkdir    idempotent
 * @property {(path: string) => Promise<RemoteItem[]>} list         files one level below
 * @property {(path: string) => Promise<RemoteItem[]>} listFolders  folders one level below
 * @property {(root: string) => Promise<RemoteItem[]>} listTree     every file below, any depth
 * @property {(path: string) => Promise<string|null>} etagOf        null when absent
 * @property {() => Promise<string|null>} [getUserId]  OPTIONAL: account/user identifier for
 *   edit attribution (`lastModifiedBy`) on the active provider
 * @property {() => Promise<void>} [disconnect]  OPTIONAL: sign out and forget the login on this
 *   device (afterwards `isAuthenticated()` is false). What "disconnect sync" in the app calls.
 * @property {() => Promise<void>} [verifyFolder]  OPTIONAL: called by fullSync before the own
 *   folder is synced; throws when the folder is no longer the one this device set up (it was
 *   reset, or set up with another key), so nothing is uploaded into it.
 */

/** Every capability a provider must declare, true or false. */
export const CAPABILITY_KEYS = Object.freeze([
  "sharing",
  "liveSync",
  "conditionalWrite",
  "strongEtag",
  "mtimeControl",
  "deltaListing",
  "resumableUpload",
  "retriesTransient",
]);

const REQUIRED_METHODS = Object.freeze([
  "isAuthenticated",
  "read",
  "write",
  "remove",
  "mkdir",
  "list",
  "listFolders",
  "listTree",
  "etagOf",
]);

/**
 * Check that something is shaped like a provider: an id, a boolean for every
 * capability, every method. Throws naming what is missing.
 * @param {unknown} provider
 * @returns {SyncProvider}
 */
export function assertProvider(provider) {
  const p = /** @type {any} */ (provider);
  if (!p || typeof p.id !== "string" || p.id === "") {
    throw new Error("SyncProvider: missing id");
  }
  for (const key of CAPABILITY_KEYS) {
    if (typeof p.capabilities?.[key] !== "boolean") {
      throw new Error(`SyncProvider ${p.id}: capability "${key}" must be declared true or false`);
    }
  }
  for (const method of REQUIRED_METHODS) {
    if (typeof p[method] !== "function") {
      throw new Error(`SyncProvider ${p.id}: missing method ${method}()`);
    }
  }
  return p;
}

/**
 * The shared notebook's root folder is gone or no longer readable (404/403): the
 * share was revoked, the owner deleted the notebook, or the mount moved. Nothing
 * may be classified, uploaded or healed when this happens.
 */
export class SharedRootMissingError extends Error {
  constructor(path, status) {
    super(`Shared notebook root ${path} is not available (${status})`);
    this.name = "SharedRootMissingError";
    this.path = path;
    this.status = status;
  }
}

/**
 * Create a delegating SyncProvider wrapper from a static provider instance or a
 * resolver function, forwarding every required and optional contract method and
 * merging `overrides`.
 * @param {SyncProvider|(() => SyncProvider)} target
 * @param {Partial<SyncProvider> & Record<string, unknown>} [overrides]
 * @returns {SyncProvider}
 */
export function wrapProvider(target, overrides = {}) {
  const isResolver = typeof target === "function";
  const resolve = isResolver ? target : () => target;
  const sample = resolve();

  const base = {
    id: sample.id,
    capabilities: { ...sample.capabilities },
  };
  for (const method of REQUIRED_METHODS) {
    base[method] = (...args) => resolve()[method](...args);
  }
  if (isResolver) {
    base.getUserId = () => resolve().getUserId?.() ?? Promise.resolve(null);
    base.disconnect = () => resolve().disconnect?.() ?? Promise.resolve();
  } else {
    if (sample.disconnect) base.disconnect = () => sample.disconnect();
    if (sample.getUserId) base.getUserId = () => sample.getUserId();
  }
  return { ...base, ...overrides };
}
