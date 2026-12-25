/**
 * An in-memory SyncProvider that satisfies the contract, and mutants of it that
 * each break exactly one requirement. Used only by providerContract.meta.test.js,
 * to prove that every check in providerContract.js is able to fail.
 *
 * `createMemoryBackend({ mutation, retries, mtimeControl })` returns a harness
 * as described in providerContract.js.
 */

import { blobBytes } from "../utils.js";

const ROOT = "/NoteBerg";

function toBytes(content) {
  if (typeof content === "string") return new TextEncoder().encode(content);
  // not instanceof: bytes can come from another realm (WebCrypto under jsdom)
  if (ArrayBuffer.isView(content))
    return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
  return content.__bytes; // Blob stand-in, see blobBytes
}

const parentsOf = (path) => {
  const parts = path.split("/").filter(Boolean);
  const out = [];
  for (let i = 1; i < parts.length; i++) out.push(`/${parts.slice(0, i).join("/")}`);
  return out;
};

const parentOf = (path) => path.slice(0, path.lastIndexOf("/")) || "/";
const nameOf = (path) => path.slice(path.lastIndexOf("/") + 1);

export function createMemoryBackend({
  mutation = null,
  retries = false,
  mtimeControl = false,
  conditionalWrite = true,
} = {}) {
  const files = new Map(); // path -> { bytes, etag, mtime }
  const folders = new Set(["/", ROOT]);
  let counter = 0;
  let pageSize = Number.POSITIVE_INFINITY;
  let requests = 0;
  let loggedIn = true;
  const failNextQueue = [];
  let failEveryRule = null;
  const is = (m) => mutation === m;
  const nextEtag = () => (is("sameEtag") ? "etag-1" : `etag-${++counter}`);
  const shown = (etag) => (is("etagQuoted") ? `"${etag}"` : etag);

  function ensureParents(path) {
    for (const p of parentsOf(path)) folders.add(p);
  }

  function request() {
    requests++;
    if (!loggedIn && !is("authIgnored")) throw new Error("Not authenticated");
    const rule = failNextQueue.shift() ?? failEveryRule;
    if (rule) {
      const error = new Error(`Injected ${rule.status}`);
      if (!is("failureLosesStatus")) error.status = rule.status;
      error.retryAfter = rule.retryAfter;
      throw error;
    }
  }

  /** Run `op`, retrying throttling and server errors the way a retrying provider must. */
  async function withRetries(op) {
    const attempts = retries && !is("retryNever") ? 4 : 1;
    let last;
    for (let i = 0; i < attempts; i++) {
      try {
        return await op();
      } catch (e) {
        last = e;
        if (!(e.status === 429 || e.status >= 500)) throw e;
      }
    }
    if (is("swallowsFailure")) return undefined;
    throw last;
  }

  function item(path, entry) {
    const full = is("pathsRelative") ? path.slice(ROOT.length) : path;
    const name = nameOf(path);
    return {
      name: is("nameEncoded") ? encodeURIComponent(name) : name,
      path: full,
      isCollection: !entry,
      lastModified: entry ? (is("mtimeIgnored") ? Date.now() : entry.mtime) : null,
      etag: entry ? shown(entry.etag) : undefined,
    };
  }

  /** The server's answer, cut into pages and read back page by page. */
  function paged(items) {
    const out = [];
    for (let i = 0; i < items.length; i += pageSize) {
      out.push(...items.slice(i, i + pageSize));
      if (is("dropsLastPage") && pageSize !== Number.POSITIVE_INFINITY) break;
    }
    return out;
  }

  function childrenOf(path) {
    const fileItems = [...files.entries()]
      .filter(([p]) => parentOf(p) === path)
      .map(([p, e]) => item(p, e));
    const folderItems = [...folders].filter((p) => parentOf(p) === path).map((p) => item(p, null));
    return { fileItems, folderItems };
  }

  const provider = {
    id: "memory",
    capabilities: {
      sharing: false,
      liveSync: false,
      conditionalWrite,
      strongEtag: true,
      mtimeControl,
      deltaListing: false,
      resumableUpload: false,
      retriesTransient: retries,
    },

    async isAuthenticated() {
      return loggedIn;
    },

    async disconnect() {
      if (!is("disconnectKeepsLogin")) loggedIn = false;
    },

    async read(path, { binary = false, reserve } = {}) {
      request();
      const entry = files.get(path);
      if (!entry) {
        if (is("readMissingThrows")) throw new Error("404");
        return { content: null, etag: null };
      }
      const etag = is("etagChangesOnRead") ? `${entry.etag}-r` : entry.etag;
      if (binary) {
        let releaseBudget;
        if (reserve && !is("neverReserves")) releaseBudget = await reserve(entry.bytes.length);
        return { content: new Blob([entry.bytes]), etag: shown(etag), releaseBudget };
      }
      if (reserve && is("textReserves")) await reserve(0);
      return { content: new TextDecoder().decode(entry.bytes), etag: shown(etag) };
    },

    async write(path, content, { mtime, ifMatch, requireAbsent } = {}) {
      return withRetries(async () => {
        if (is("failureStoresAnyway") && failNextQueue.length) {
          ensureParents(path);
          files.set(path, { bytes: toBytes(content), etag: nextEtag(), mtime: Date.now() });
        }
        request();
        if (is("mtimeOptionThrows") && mtime != null && !mtimeControl) throw new Error("mtime");
        const existing = files.get(path);
        if (conditionalWrite && !is("ignoresIfMatch")) {
          const conflict = is("staleStatus409") ? 409 : 412;
          const reject = () => {
            const e = new Error(`Conflict for ${path}`);
            e.status = conflict;
            throw e;
          };
          if (ifMatch && (is("ifMatchAlwaysFails") || existing?.etag !== ifMatch)) reject();
          if (requireAbsent && existing && !is("requireAbsentIgnored")) reject();
        }
        if (!folders.has(parentOf(path)) && !is("writeCreatesParents")) {
          const e = new Error(`The folder of ${path} does not exist`);
          e.status = 409;
          throw e;
        }
        ensureParents(path);
        let bytes =
          typeof content === "string" || ArrayBuffer.isView(content)
            ? toBytes(content)
            : await blobBytes(content);
        if (is("binaryCorrupts") && bytes.length > 0) {
          bytes = bytes.slice();
          bytes[0] ^= 1;
        }
        if (is("chunkTruncates") && bytes.length > 1024) bytes = bytes.slice(0, 1024);
        const etag = nextEtag();
        files.set(path, {
          bytes,
          etag,
          mtime: mtimeControl && mtime != null ? new Date(mtime).getTime() : Date.now(),
        });
        return shown(etag);
      });
    },

    async remove(path) {
      request();
      if (is("removeMissingThrows") && !files.has(path) && !folders.has(path)) {
        throw new Error("404");
      }
      files.delete(path);
      if (folders.has(path)) {
        folders.delete(path);
        if (!is("removeLeavesChildren")) {
          for (const p of [...files.keys()]) if (p.startsWith(`${path}/`)) files.delete(p);
          for (const p of [...folders]) if (p.startsWith(`${path}/`)) folders.delete(p);
        }
      }
      return true;
    },

    async mkdir(path) {
      request();
      if (is("mkdirTwiceFails") && folders.has(path)) throw new Error("405");
      if (!folders.has(parentOf(path))) {
        const e = new Error(`The folder of ${path} does not exist`);
        e.status = 409;
        throw e;
      }
      if (!is("mkdirNoop")) folders.add(path);
      return true;
    },

    async list(path) {
      request();
      if (is("listMissingThrows") && !folders.has(path)) throw new Error("404");
      const { fileItems, folderItems } = childrenOf(path);
      return paged(is("listIncludesFolders") ? [...fileItems, ...folderItems] : fileItems);
    },

    async listFolders(path) {
      request();
      const { fileItems, folderItems } = childrenOf(path);
      return paged(is("listFoldersIncludesFiles") ? [...folderItems, ...fileItems] : folderItems);
    },

    async listTree(root) {
      request();
      const inside = (p) => p === root || p.startsWith(`${root}/`);
      const all = [...files.entries()].filter(([p]) => inside(p));
      const level = is("listTreeFlat") ? all.filter(([p]) => parentOf(p) === root) : all;
      return paged(level.map(([p, e]) => item(p, e)));
    },

    async etagOf(path) {
      request();
      const entry = files.get(path);
      if (!entry && is("etagOfMissingThrows")) throw new Error("404");
      return entry ? shown(entry.etag) : null;
    },
  };

  if (is("missingCapability")) delete provider.capabilities.retriesTransient;

  return {
    provider,
    makeProvider: () => provider,
    seedFolder(path) {
      ensureParents(path);
      folders.add(path);
    },
    seed(path, content) {
      ensureParents(path);
      files.set(path, { bytes: toBytes(content), etag: nextEtag(), mtime: Date.now() });
    },
    // What a sync story needs to look at and to set up on "the server", under the
    // same names the WebDAV mock uses (see __fixtures__/syncScenarios.js)
    requests: [],
    files: {
      get: (path) =>
        files.has(path)
          ? {
              isCollection: false,
              content: new TextDecoder().decode(files.get(path).bytes),
              etag: files.get(path).etag,
            }
          : undefined,
      delete: (path) => files.delete(path),
    },
    seedNotebook(id, { title = "Notebook", modified = Date.now(), ...rest } = {}) {
      this.seed(
        `${ROOT}/notebooks/${id}/_notebook.json`,
        JSON.stringify({ id, title, modified, ...rest }),
      );
      folders.add(`${ROOT}/notebooks/${id}/notes`);
      return this;
    },
    seedNote(notebookId, note) {
      const dir = notebookId ? `${ROOT}/notebooks/${notebookId}/notes` : `${ROOT}/quickNotes`;
      this.seedFolder(dir);
      this.seed(`${dir}/${note.id}.json`, JSON.stringify(note));
      return this;
    },
    seedTombstone(notebookId, tombstone) {
      const path = notebookId
        ? `${ROOT}/notebooks/${notebookId}/_tombstones.json`
        : `${ROOT}/notebooks/_tombstones.json`;
      this.seed(path, JSON.stringify(tombstone));
      return this;
    },
    stored: (path) => (files.has(path) ? new TextDecoder().decode(files.get(path).bytes) : null),
    storedBytes: (path) => (files.has(path) ? files.get(path).bytes : null),
    has: (path) => files.has(path) || folders.has(path),
    failNextWrite: (rule) => failNextQueue.push(rule),
    failEveryWrite: (rule) => {
      failEveryRule = rule;
    },
    clearFaults: () => {
      failNextQueue.length = 0;
      failEveryRule = null;
    },
    setPageSize: (n) => {
      pageSize = n;
    },
    requestCount: () => requests,
    signOut: async () => {
      loggedIn = false;
    },
  };
}
