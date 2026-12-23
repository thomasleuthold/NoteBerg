/**
 * The OneDrive SyncProvider: Microsoft Graph, inside the app's own folder
 * (OneDrive: Apps/NoteBerg, scope Files.ReadWrite.AppFolder).
 *
 * Contract: ../SyncProvider.js, checked by ../__contract__/providerContract.js.
 * What was seen on the real service while building this (the spike, 2026-11-23)
 * is noted where it matters:
 *  - etags look like "{GUID},N" and `If-Match` works (412 when it does not match);
 *  - a PUT creates missing parent folders, which the engine must NOT get (see
 *    "the folder guard" below);
 *  - names are case-insensitive.
 *
 * The app's paths start with /NoteBerg; the provider maps that to the app folder
 * root, so the files lie in Apps/NoteBerg/notebooks/..., not Apps/NoteBerg/NoteBerg/....
 */

import { trimSlash } from "../utils.js";
import { createGraphClient } from "./graphClient.js";

const GRAPH = "https://graph.microsoft.com/v1.0";
const APP_ROOT = `${GRAPH}/me/drive/special/approot`;
const ENGINE_ROOT = "/NoteBerg";

const KIB320 = 327_680; // upload chunks are a multiple of this (Graph's rule)
const LIST_FIELDS = "id,name,eTag,size,lastModifiedDateTime,folder,file";
const FEED_FIELDS = `${LIST_FIELDS},parentReference,deleted`;

const stripQuotes = (etag) => (etag ?? "").replace(/^"|"$/g, "");

function statusError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/** "/NoteBerg/a/b" -> "a/b" ("" for the app folder). Refuses anything outside. */
function relOf(path) {
  if (typeof path !== "string" || !(path === ENGINE_ROOT || path.startsWith(`${ENGINE_ROOT}/`))) {
    throw new Error(`Path is outside ${ENGINE_ROOT}: ${path}`);
  }
  const parts = path.slice(ENGINE_ROOT.length).split("/").filter(Boolean);
  if (parts.some((part) => part === ".." || part === ".")) {
    throw new Error(`Invalid path: ${path}`);
  }
  return parts.join("/");
}

/** The Graph address of an item by its path in the app folder; `suffix` is "/content", "/children", ... */
function itemUrl(rel, suffix = "") {
  if (rel === "") return `${APP_ROOT}${suffix}`;
  return `${APP_ROOT}:/${rel.split("/").map(encodeURIComponent).join("/")}:${suffix}`;
}

const parentOf = (rel) => rel.split("/").slice(0, -1).join("/");
const textBytes = (s) => new TextEncoder().encode(s).length;

/**
 * @param {object} options
 * @param {(url: string, init?: object) => Promise<Response>} options.http  sends no Origin header (./http.js)
 * @param {ReturnType<import("../oauth/tokenStore.js").createTokenStore>} options.tokenStore
 * @param {number} [options.chunkSize]  a write above this many bytes uses an upload session (default 4 MiB)
 * @param {number} [options.uploadChunkBytes]  size of one session chunk, rounded down to a multiple of 320 KiB (default 7.5 MiB)
 * @param {number} [options.retryDelayMs] @param {number} [options.maxRetries] @param {number} [options.maxRetryAfterMs] @param {() => number} [options.random] @param {(ms:number)=>Promise<void>} [options.sleep]
 * @param {() => number} [options.now]
 * @param {number} [options.folderTtlMs]  how long a folder known to exist is trusted (default 30 s)
 * @param {number|(() => number)} [options.listPageSize]  items per page when listing (default 200, Graph's maximum); a function is read at each call
 * @param {string} [options.baseFolder]  work in this sub-folder of the app folder instead of its root (tests on the real service only)
 * @returns {import("../SyncProvider.js").SyncProvider}
 */
export function createOneDriveProvider({
  http,
  tokenStore,
  chunkSize = 4 * 1024 * 1024,
  uploadChunkBytes = 24 * KIB320,
  retryDelayMs,
  maxRetries,
  maxRetryAfterMs,
  random,
  sleep,
  now = Date.now,
  folderTtlMs = 30_000,
  baseFolder = "",
  listPageSize = 200,
}) {
  const graph = createGraphClient({
    http,
    tokenStore,
    retryDelayMs,
    maxRetries,
    maxRetryAfterMs,
    random,
    sleep,
    now,
  });
  // Where the engine's /NoteBerg lies inside the app folder: its root, or (for tests on the
  // real service) a throwaway sub-folder, so that real notes are never touched
  const at = (rel, suffix = "") =>
    itemUrl(baseFolder ? (rel ? `${baseFolder}/${rel}` : baseFolder) : rel, suffix);
  const sessionChunk = Math.max(KIB320, Math.floor(uploadChunkBytes / KIB320) * KIB320);

  let sessionUploadQueue = Promise.resolve();
  function enqueueSessionPut(fn) {
    const run = sessionUploadQueue.then(fn, fn);
    sessionUploadQueue = run.catch(() => {});
    return run;
  }

  // ─── the folder guard ──────────────────────────────────────────────────────
  // Graph creates the parent folders of a file a PUT writes. The engine relies on
  // the opposite (WebDAV): it creates folders itself, and an upload for a notebook
  // another device purged must fail, not bring the folder back. So before a write
  // the provider checks that the folder is there. The answer is remembered for a
  // short time so that a sync of many notes does not ask for every one; a folder
  // that disappears within that time can be recreated by a write (a limitation).
  const knownFolders = new Map(); // lower-case rel -> { id, until }
  let rootReady = false;
  let rawAppRootId = null; // case-preserved for item URLs
  let appRootId = null; // lower case, known once the app folder was asked for
  let rootFolderId = null; // case-preserved ID of engine root (/NoteBerg)

  function getKnownFolder(rel) {
    if (rel === "") return rootReady ? { id: rootFolderId, until: Infinity } : null;
    const entry = knownFolders.get(rel.toLowerCase());
    return entry && entry.until > now() ? entry : null;
  }

  /**
   * Creates a folder below another one. Measured on the real service: a POST to
   * `special/approot/children` or `approot:/path:/children` is refused with 400
   * invalidRequest, whatever the body; only `items/{id}/children` works. So the
   * parent's id is looked up first when not already cached.
   * @returns {Promise<{status: number, id: string|null}>} the HTTP status (201, 409, or 404) and created id
   */
  async function createFolder(parentRel, name, parentId = null, parentUrl = at(parentRel)) {
    let resolvedParentId = parentId;
    if (!resolvedParentId) {
      const parent = await graph.send("GET", `${parentUrl}?$select=id`);
      if (parent.status === 404) return { status: 404, id: null };
      if (!parent.ok)
        throw await graph.failure(parent, `Look at folder ${parentRel || ENGINE_ROOT}`);
      resolvedParentId = (await parent.json()).id;
    }
    const response = await graph.send(
      "POST",
      `${GRAPH}/me/drive/items/${encodeURIComponent(resolvedParentId)}/children`,
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          folder: {},
          "@microsoft.graph.conflictBehavior": "fail",
        }),
      },
    );
    if (response.status === 404) {
      if (parentRel) forget(parentRel);
      return { status: 404, id: null };
    }
    if (response.status === 409) return { status: 409, id: null };
    if (!response.ok) {
      throw await graph.failure(
        response,
        `Create folder ${parentRel ? `${parentRel}/` : ""}${name}`,
      );
    }
    const created = await response.json().catch(() => null);
    return { status: response.status, id: created?.id ? String(created.id) : null };
  }

  async function ensureRoot() {
    if (rootReady) return rootFolderId;
    const response = await graph.send("GET", `${APP_ROOT}?$select=id`); // creates the app folder
    if (!response.ok) throw await graph.failure(response, "OneDrive app folder");
    rawAppRootId = String((await response.json()).id ?? "") || null;
    appRootId = rawAppRootId?.toLowerCase() || null;
    if (baseFolder) {
      const created = await createFolder("", baseFolder, rawAppRootId, APP_ROOT);
      rootFolderId = created.id;
    } else {
      rootFolderId = rawAppRootId;
    }
    rootReady = true;
    return rootFolderId;
  }

  async function ensureFolder(rel) {
    if (rel === "") return ensureRoot();
    const cached = getKnownFolder(rel);
    if (cached) return cached.id;
    const key = rel.toLowerCase();
    const response = await graph.send("GET", `${at(rel)}?$select=id,folder`);
    if (response.status === 404) {
      knownFolders.delete(key);
      throw statusError(409, `The folder ${rel} does not exist`);
    }
    if (!response.ok) throw await graph.failure(response, `Look at folder ${rel}`);
    const body = await response.json();
    if (!body.folder) throw statusError(409, `${rel} is not a folder`);
    const id = body.id ? String(body.id) : null;
    knownFolders.set(key, { id, until: now() + folderTtlMs });
    return id;
  }

  function forget(rel) {
    const key = rel.toLowerCase();
    for (const k of [...knownFolders.keys()]) {
      if (k === key || k.startsWith(`${key}/`)) knownFolders.delete(k);
    }
  }

  // ─── listing ───────────────────────────────────────────────────────────────
  /**
   * Every file below the engine root through the change feed read from the start
   * (all items of the app folder, flat, each naming its parent). Read-your-writes
   * and the same etags as the folder listing were checked against the real service.
   * @returns {Promise<Array<{rel: string, item: object}>|null>} null when the feed
   *   cannot be used (not offered, breaks off, or a parent is missing)
   */
  async function treeByFeed() {
    await ensureRoot();
    if (!appRootId) return null;
    const items = [];
    let url = `${APP_ROOT}/delta?$select=${FEED_FIELDS}&$top=200`;
    while (url) {
      const response = await graph.send("GET", url);
      if (!response.ok) return null;
      const body = await response.json();
      items.push(...(body.value ?? []));
      url = body["@odata.nextLink"] ?? null;
    }

    const byId = new Map();
    for (const item of items) {
      const id = String(item.id).toLowerCase();
      if (item.deleted) byId.delete(id);
      else byId.set(id, item);
    }
    const rels = new Map(); // id -> path below the app folder
    const relFor = (item) => {
      const id = String(item.id).toLowerCase();
      if (rels.has(id)) return rels.get(id);
      const parentId = String(item.parentReference?.id ?? "").toLowerCase();
      let rel = null;
      if (parentId === appRootId) rel = item.name;
      else {
        const parent = byId.get(parentId);
        const parentRel = parent ? relFor(parent) : null;
        if (parentRel !== null) rel = `${parentRel}/${item.name}`;
      }
      rels.set(id, rel);
      return rel;
    };

    const base = baseFolder ? `${baseFolder}/`.toLowerCase() : "";
    const files = [];
    const seenFolders = new Map();
    const until = now() + folderTtlMs;
    for (const item of byId.values()) {
      if (String(item.id).toLowerCase() === appRootId) continue;
      const rel = relFor(item);
      if (rel === null) return null; // a parent is missing: do not guess
      if (base) {
        if (rel.toLowerCase() === baseFolder.toLowerCase()) {
          if (item.id) rootFolderId = String(item.id);
          continue;
        }
        if (!rel.toLowerCase().startsWith(base)) continue;
      }
      const engineRel = base ? rel.slice(base.length) : rel;
      if (item.folder) {
        // The engine makes its folders at the start of every sync; the listing just
        // showed these, so that costs no request now (trusted as long as any known folder)
        seenFolders.set(engineRel.toLowerCase(), {
          id: item.id ? String(item.id) : null,
          until,
        });
        continue;
      }
      if (!item.file) continue;
      const dir = engineRel.split("/").slice(0, -1).join("/");
      files.push({
        rel: engineRel,
        item: asRemoteItem(dir ? `${ENGINE_ROOT}/${dir}` : ENGINE_ROOT, item),
      });
    }
    // Reconcile the folder guard against the full authoritative tree so folders
    // purged on another device are evicted immediately instead of outliving TTL.
    knownFolders.clear();
    for (const [k, exp] of seenFolders) knownFolders.set(k, exp);
    return files;
  }

  /** Every child of a folder, following the pages; null when the folder is not there. */
  async function children(rel) {
    if (rel === "") await ensureRoot();
    const items = [];
    const top = typeof listPageSize === "function" ? listPageSize() : listPageSize;
    let url = `${at(rel, "/children")}?$top=${top}&$select=${LIST_FIELDS}`;
    while (url) {
      const response = await graph.send("GET", url);
      if (response.status === 404) return null;
      if (!response.ok) throw await graph.failure(response, `List ${rel || ENGINE_ROOT}`);
      const body = await response.json();
      items.push(...(body.value ?? []));
      url = body["@odata.nextLink"] ?? null;
    }
    return items;
  }

  const asRemoteItem = (basePath, item) => ({
    name: item.name,
    path: `${trimSlash(basePath)}/${item.name}`,
    isCollection: Boolean(item.folder),
    lastModified: Date.parse(item.lastModifiedDateTime) || null,
    etag: stripQuotes(item.eTag),
    size: item.size,
  });

  // ─── writing ───────────────────────────────────────────────────────────────
  async function simplePut(rel, content, { ifMatch, requireAbsent }) {
    const isBlob = typeof Blob !== "undefined" && content instanceof Blob;
    const headers = {
      "Content-Type": isBlob ? content.type || "application/octet-stream" : "application/json",
    };
    if (ifMatch) headers["If-Match"] = `"${ifMatch}"`;
    const query = requireAbsent ? "?@microsoft.graph.conflictBehavior=fail" : "";
    const response = await graph.send("PUT", `${at(rel, "/content")}${query}`, {
      headers,
      body: content,
    });
    if (response.status === 412 || (requireAbsent && response.status === 409)) {
      throw statusError(412, `Upload conflict (412) for ${rel}: the file is not as expected`);
    }
    if (!response.ok) throw await graph.failure(response, `Upload ${rel}`);
    return stripQuotes((await response.json()).eTag);
  }

  async function sessionPut(rel, blob, { ifMatch, requireAbsent }) {
    const create = await graph.send("POST", at(rel, "/createUploadSession"), {
      headers: {
        "Content-Type": "application/json",
        ...(ifMatch ? { "If-Match": `"${ifMatch}"` } : {}),
      },
      body: JSON.stringify({
        item: { "@microsoft.graph.conflictBehavior": requireAbsent ? "fail" : "replace" },
      }),
    });
    if (create.status === 412 || (requireAbsent && create.status === 409)) {
      throw statusError(412, `Upload conflict (412) for ${rel}: the file is not as expected`);
    }
    if (!create.ok) throw await graph.failure(create, `Start upload of ${rel}`);
    const { uploadUrl } = await create.json();

    const total = blob.size;
    let offset = 0;
    let item = null;
    try {
      while (offset < total) {
        const end = Math.min(offset + sessionChunk, total);
        // The upload address is pre-signed: a login header on it is refused
        const response = await graph.send("PUT", uploadUrl, {
          auth: false,
          headers: {
            "Content-Length": String(end - offset),
            "Content-Range": `bytes ${offset}-${end - 1}/${total}`,
          },
          body: blob.slice(offset, end),
        });
        if (response.status === 202) {
          offset = end;
          continue;
        }
        if (response.status === 200 || response.status === 201) {
          item = await response.json();
          break;
        }
        if (response.status === 412 || (response.status === 409 && requireAbsent)) {
          throw statusError(412, `Upload conflict (412) for ${rel}: the file is not as expected`);
        }
        throw await graph.failure(response, `Upload chunk of ${rel}`);
      }
    } catch (error) {
      graph.send("DELETE", uploadUrl, { auth: false }).catch(() => {}); // free the session
      throw error;
    }
    if (!item) throw new Error(`Upload of ${rel} ended without an answer from OneDrive`);
    return stripQuotes(item.eTag);
  }

  return {
    id: "onedrive",
    capabilities: {
      sharing: false,
      liveSync: false,
      conditionalWrite: true,
      strongEtag: true,
      mtimeControl: false, // a plain PUT cannot set the modification time
      deltaListing: false,
      resumableUpload: false,
      retriesTransient: true,
    },

    ...(baseFolder
      ? {
          /** Delete the sub-folder this provider works in (for tests on the real service). */
          async destroyBaseFolder() {
            knownFolders.clear();
            rootReady = false;
            rawAppRootId = null;
            appRootId = null;
            rootFolderId = null;
            const response = await graph.send("DELETE", at(""));
            if (!response.ok && response.status !== 404) {
              throw await graph.failure(response, `Delete ${baseFolder}`);
            }
          },
        }
      : {}),

    isAuthenticated: () => tokenStore.isSignedIn(),
    disconnect: () => tokenStore.signOut(),
    async getUserId() {
      if (!(await tokenStore.isSignedIn())) return null;
      const account = await tokenStore.getAccount();
      // The opaque account id, not the email: this lands in the note files
      return account?.id ?? null;
    },

    async read(path, { binary = false, reserve = null } = {}) {
      const rel = relOf(path);
      // The metadata first, the download second: if the file changes in between,
      // the etag is older than the content, and the next sync simply looks again.
      // The other order could hand out an etag newer than the content.
      const metaResponse = await graph.send(
        "GET",
        `${at(rel)}?$select=id,eTag,size,file,@microsoft.graph.downloadUrl`,
      );
      if (metaResponse.status === 404) return { content: null, etag: null };
      if (!metaResponse.ok) throw await graph.failure(metaResponse, `Read ${rel}`);
      const meta = await metaResponse.json();
      if (!meta.file) return { content: null, etag: null }; // a folder is not a file

      const release = binary && reserve ? await reserve(meta.size ?? 0) : null;
      try {
        const link = meta["@microsoft.graph.downloadUrl"];
        const response = link
          ? await graph.send("GET", link, { auth: false })
          : await graph.send("GET", at(rel, "/content"));
        if (response.status === 404) {
          release?.();
          return { content: null, etag: null };
        }
        if (!response.ok) throw await graph.failure(response, `Download ${rel}`);
        const content = binary ? await response.blob() : await response.text();
        return {
          content,
          etag: stripQuotes(meta.eTag),
          ...(release ? { releaseBudget: release } : {}),
        };
      } catch (error) {
        release?.();
        throw error;
      }
    },

    async write(path, content, { ifMatch = null, requireAbsent = false } = {}) {
      const rel = relOf(path);
      if (rel === "") throw new Error("The app folder cannot be written as a file");
      await ensureFolder(parentOf(rel));
      const isBlob = typeof Blob !== "undefined" && content instanceof Blob;
      const size = isBlob ? content.size : textBytes(content);
      const options = { ifMatch, requireAbsent };
      return size > chunkSize
        ? enqueueSessionPut(() => sessionPut(rel, isBlob ? content : new Blob([content]), options))
        : simplePut(rel, content, options);
    },

    async remove(path) {
      const rel = relOf(path);
      forget(rel);
      const response = await graph.send("DELETE", at(rel));
      if (response.status === 404) return true;
      if (!response.ok) throw await graph.failure(response, `Delete ${rel}`);
      return true;
    },

    async mkdir(path) {
      if (path === "/") return true;
      const rel = relOf(path);
      if (rel === "") {
        await ensureRoot();
        return true;
      }
      if (getKnownFolder(rel)) return true; // known to be there
      const parentRel = parentOf(rel);
      const parentId = await ensureFolder(parentRel);
      const { status, id } = await createFolder(parentRel, rel.split("/").pop(), parentId);
      if (status === 404) throw statusError(409, `The folder of ${rel} does not exist`);
      knownFolders.set(rel.toLowerCase(), { id, until: now() + folderTtlMs });
      return true; // created, or it was already there
    },

    async list(path) {
      const items = await children(relOf(path));
      return (items ?? []).filter((i) => !i.folder).map((i) => asRemoteItem(path, i));
    },

    async listFolders(path) {
      const items = await children(relOf(path));
      return (items ?? []).filter((i) => i.folder).map((i) => asRemoteItem(path, i));
    },

    async listTree(root) {
      // One request per page of 200 items instead of one per folder: measured on a
      // real account (10 notebooks, 169 notes) 2 requests and 2 s against 55 and 5 s.
      // Anything unexpected falls back to walking the folders.
      const viaFeed = await treeByFeed().catch(() => null);
      if (viaFeed) {
        const prefix = relOf(root) ? `${relOf(root)}/`.toLowerCase() : "";
        return viaFeed.filter((f) => f.rel.toLowerCase().startsWith(prefix)).map((f) => f.item);
      }
      const files = [];
      let level = [{ rel: relOf(root), path: trimSlash(root) }];
      let first = true;
      while (level.length > 0) {
        const lists = await Promise.all(level.map((folder) => children(folder.rel)));
        if (first && lists[0] === null) return []; // the root is not there
        first = false;
        const next = [];
        lists.forEach((items, i) => {
          for (const item of items ?? []) {
            const remote = asRemoteItem(level[i].path, item);
            if (item.folder)
              next.push({
                rel: `${level[i].rel}/${item.name}`.replace(/^\//, ""),
                path: remote.path,
              });
            else files.push(remote);
          }
        });
        level = next;
      }
      return files;
    },

    async etagOf(path) {
      const rel = relOf(path);
      const response = await graph.send("GET", `${at(rel)}?$select=eTag`);
      if (response.status === 404) return null;
      if (!response.ok) throw await graph.failure(response, `Look at ${rel}`);
      return stripQuotes((await response.json()).eTag) || null;
    },
  };
}
