/**
 * The Google Drive SyncProvider: Drive API v3, inside the hidden app data folder
 * (scope drive.appdata).
 *
 * Contract: ../SyncProvider.js, checked by ../__contract__/providerContract.js.
 * Decisions: documentation/sync_architecture.md, provider decision D12.
 *
 * What Drive is, and what this file does about it:
 *
 *  - IDs, not paths. Names are not unique. The provider keeps a cache from path
 *    to ID and finds the rest by name. When it finds several files or folders
 *    with one name in one folder (two devices created it at once) the OLDEST
 *    wins (creation time, then ID: the same choice on every device); the others
 *    are removed, a folder's contents are moved to the winner first.
 *  - No etag. The etag is `md5Checksum`, the same in the answer of a write, of a
 *    read and of a listing. Writing identical bytes again keeps it, which is what
 *    an unchanged file should do.
 *  - No conditional write. `ifMatch` and `requireAbsent` are checked before the
 *    write (a small race remains: last writer wins and the next sync merges).
 *    Declared as `conditionalWrite: false`.
 *  - The listing lags behind writes (`files.list` is eventually consistent), a read
 *    by ID does not. So IDs are verified by ID, never by a listing, and what this
 *    provider wrote or deleted itself is laid over the listings for a while.
 *  - Without "write to this path", every file would cost a lookup by name first. So the IDs
 *    and checksums a listing showed (and what this provider wrote) are kept for a few
 *    minutes: a read is then one request, a plain write too. Where it matters (`ifMatch`,
 *    `requireAbsent`) Drive is asked anyway, and what Drive contradicts is forgotten.
 *  - A create that lost its answer must not leave a second file: new files get
 *    an ID from `generateIds`, so the same create sent again is a 409 that is
 *    recognised as "already done".
 *  - A write below a folder that is not there fails with 409 and creates
 *    nothing (the engine creates folders itself), as on every provider.
 *  - Deleting a folder takes its contents along, but a moment later (seen live: still
 *    there right after, gone a second or two on). So `remove` is one request, and
 *    for that moment a whole-space listing can contain files whose parent is already
 *    gone. Those are left out of the tree (and removed if they are still there when
 *    a later listing finds them, which is a safety net, not the way a folder goes).
 *
 * The app's paths start with /NoteBerg; the provider maps that to the root of the
 * app data folder.
 */

import { blobBytes, runInBatches, trimSlash } from "../utils.js";
import { createDriveClient } from "./driveClient.js";

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const ENGINE_ROOT = "/NoteBerg";
const FOLDER = "application/vnd.google-apps.folder";
const KIB256 = 262_144; // a resumable chunk is a multiple of this, except the last
const FILE_FIELDS = "id,name,mimeType,md5Checksum,version,modifiedTime,createdTime,size,parents";
const LIST_FIELDS = `nextPageToken,files(${FILE_FIELDS})`;

const encoder = new TextEncoder();

function statusError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

/** "/NoteBerg/a/b" -> "a/b" ("" for the app data folder). Refuses anything outside. */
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

const parentOf = (rel) => rel.split("/").slice(0, -1).join("/");
const nameOf = (rel) => rel.split("/").pop();
const isFolder = (file) => file.mimeType === FOLDER;

/** A value in a Drive query string: 'it\'s'. */
const quote = (text) => `'${text.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** Oldest first: creation time, then ID. The same order on every device. */
function byAge(a, b) {
  if (a.createdTime !== b.createdTime) return a.createdTime < b.createdTime ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function randomBoundary() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `nb_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** multipart/related with the metadata first and the content second. */
function multipartBody(meta, bytes, mimeType) {
  const boundary = randomBoundary();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0);
  body.set(bytes, head.length);
  body.set(tail, head.length + bytes.length);
  return { body, contentType: `multipart/related; boundary=${boundary}` };
}

/**
 * @param {object} options
 * @param {(url: string, init?: object) => Promise<Response>} options.http
 * @param {ReturnType<import("../oauth/tokenStore.js").createTokenStore>} options.tokenStore
 * @param {number} [options.chunkSize]  a write above this many bytes is a resumable upload (default 4 MiB)
 * @param {number} [options.uploadChunkBytes]  size of one chunk, rounded down to a multiple of 256 KiB (default 8 MiB)
 * @param {number} [options.retryDelayMs] @param {number} [options.maxRetries] @param {number} [options.maxRetryAfterMs] @param {() => number} [options.random] @param {(ms:number)=>Promise<void>} [options.sleep]
 * @param {() => number} [options.now]
 * @param {number} [options.folderTtlMs]  how long a folder known to exist is trusted before it is looked at again (default 30 s)
 * @param {number} [options.indexTtlMs]  how long what a listing (or a write) showed about a file is trusted without asking again (default 5 min)
 * @param {number} [options.listingGraceMs]  how long what this provider wrote or deleted is laid over listings (default 10 s; the listing was seen to lag by 0.3 s)
 * @param {number|(() => number)} [options.listPageSize]  items per page when listing (default 1000, Drive's maximum)
 * @param {string} [options.baseFolder]  work in this folder of the app data folder instead of its root (tests on the real service only)
 * @returns {import("../SyncProvider.js").SyncProvider}
 */
export function createDriveProvider({
  http,
  tokenStore,
  chunkSize = 4 * 1024 * 1024,
  uploadChunkBytes = 32 * KIB256,
  retryDelayMs,
  maxRetries,
  maxRetryAfterMs,
  random,
  sleep,
  now = Date.now,
  folderTtlMs = 30_000,
  indexTtlMs = 5 * 60_000,
  listingGraceMs = 10_000,
  listPageSize = 1000,
  baseFolder = "",
}) {
  const drive = createDriveClient({
    http,
    tokenStore,
    retryDelayMs,
    maxRetries,
    maxRetryAfterMs,
    random,
    sleep,
    now,
  });
  const sessionChunk = Math.max(KIB256, Math.floor(uploadChunkBytes / KIB256) * KIB256);

  let sessionQueue = Promise.resolve();
  function enqueueSession(fn) {
    const run = sessionQueue.then(fn, fn);
    sessionQueue = run.catch(() => {});
    return run;
  }

  async function json(response, what) {
    if (!response.ok) throw await drive.failure(response, what);
    return response.json();
  }

  // ─── IDs for new files ─────────────────────────────────────────────────────
  // A file created under an ID of our own can be created again after a lost answer:
  // the second try is a 409, not a second file.
  const idPool = [];
  // The ID a create of this path was last sent with. If that create fails (also by a lost
  // answer) the next one reuses it: it cannot leave a second file behind, whether or not
  // the first one went through.
  const pendingIds = new Map(); // rel -> id
  async function idForCreate(rel) {
    if (!pendingIds.has(rel)) pendingIds.set(rel, await takeId());
    return pendingIds.get(rel);
  }
  async function takeId() {
    if (idPool.length === 0) {
      const response = await drive.send(
        "GET",
        `${API}/files/generateIds?${new URLSearchParams({ count: "100", space: "appDataFolder" })}`,
      );
      idPool.push(...(await json(response, "Reserve file IDs")).ids);
    }
    return idPool.shift();
  }

  // ─── what we know: IDs by path, and what we wrote ──────────────────────────
  const folderIds = new Map(); // rel -> { id, until }: a folder, trusted until `until`
  const fileIds = new Map(); // rel -> id
  const recent = new Map(); // id -> { rel, file, at }: written here, laid over listings
  const gone = new Map(); // id -> at: deleted here, hidden from listings
  // What listings and own writes showed of the files: path -> { id, md5, size, at }. A listing
  // that covered a folder (or the whole tree) also says which files are NOT there.
  const index = new Map();
  const listedAt = { tree: 0, levels: new Map() }; // when the whole tree / a folder was last listed
  let rootId = null; // the app data folder
  let engineRootId = null; // where /NoteBerg is: the same, or a sub-folder (tests on the real service)

  function forgetRel(rel) {
    for (const map of [folderIds, fileIds, index, listedAt.levels]) {
      for (const key of [...map.keys()]) {
        if (key === rel || key.startsWith(`${rel}/`)) map.delete(key);
      }
    }
  }
  function forgetId(id) {
    for (const [rel, entry] of [...folderIds]) if (entry.id === id) forgetRel(rel);
    for (const [rel, fileId] of [...fileIds]) if (fileId === id) fileIds.delete(rel);
    for (const [rel, entry] of [...index]) if (entry.id === id) index.delete(rel);
    if (id === engineRootId) engineRootId = null;
    // What was written here lies over listings; a folder that is gone takes that with it
    for (const [key, entry] of recent) {
      if (entry.file.id === id || entry.file.parents?.[0] === id) recent.delete(key);
    }
  }
  function prune() {
    const t = now();
    for (const [id, entry] of recent) if (entry.at + listingGraceMs < t) recent.delete(id);
    for (const [id, at] of gone) if (at + listingGraceMs < t) gone.delete(id);
  }
  function noteWritten(rel, file) {
    gone.delete(file.id);
    recent.set(file.id, { rel, file, at: now() });
    if (isFolder(file)) folderIds.set(rel, { id: file.id, until: now() + folderTtlMs });
    else {
      fileIds.set(rel, file.id);
      noteIndexed(rel, file);
    }
  }
  function noteIndexed(rel, file) {
    index.set(rel, { id: file.id, md5: file.md5Checksum, size: file.size, at: now() });
  }
  const indexed = (rel) => {
    const entry = index.get(rel);
    return entry && entry.at + indexTtlMs > now() ? entry : null;
  };
  /** Did a recent listing cover this folder (so that a file missing from the index is not there)? */
  const listedRecently = (folderRel) =>
    listedAt.tree + indexTtlMs > now() ||
    (listedAt.levels.get(folderRel) ?? Number.NEGATIVE_INFINITY) + indexTtlMs > now();
  function noteGone(id, rel) {
    gone.set(id, now());
    recent.delete(id);
    for (const [key, entry] of [...index]) if (entry.id === id) index.delete(key);
    if (rel) {
      for (const [other, entry] of recent) {
        if (entry.rel === rel || entry.rel.startsWith(`${rel}/`)) recent.delete(other);
      }
    }
  }

  // ─── looking at Drive ──────────────────────────────────────────────────────
  /** One file by ID, always current; null when it is gone (or in the trash). */
  async function getMeta(id) {
    const response = await drive.send(
      "GET",
      `${API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ fields: FILE_FIELDS })}`,
    );
    if (response.status === 404) return null;
    const file = await json(response, "Look at a file");
    return file.trashed ? null : file;
  }

  /** Every file the query matches, following the pages. */
  async function listAll(q, what) {
    const files = [];
    const pageSize = typeof listPageSize === "function" ? listPageSize() : listPageSize;
    let pageToken = null;
    do {
      const params = new URLSearchParams({
        spaces: "appDataFolder",
        q,
        pageSize: String(pageSize),
        fields: LIST_FIELDS,
        ...(pageToken ? { pageToken } : {}),
      });
      const body = await json(await drive.send("GET", `${API}/files?${params}`), what);
      files.push(...(body.files ?? []));
      pageToken = body.nextPageToken ?? null;
    } while (pageToken);
    return files;
  }

  /**
   * A listing below a folder. SEEN (2026-11-26): asking for the children of a folder that
   * is not there is a 404, not an empty list. Such a folder lists as empty and is forgotten.
   */
  async function belowFolder(parentId, run) {
    try {
      return await run();
    } catch (error) {
      if (error?.status !== 404) throw error;
      forgetId(parentId);
      return [];
    }
  }

  const childrenOf = (parentId) =>
    belowFolder(parentId, () =>
      listAll(`${quote(parentId)} in parents and trashed = false`, "List a folder"),
    );

  /** The matches of one name below one folder, exact names only. */
  async function namedIn(parentId, name) {
    const found = await belowFolder(parentId, () =>
      listAll(
        `${quote(parentId)} in parents and name = ${quote(name)} and trashed = false`,
        `Look for ${name}`,
      ),
    );
    // The query compares names without regard to case; Drive's names are case-sensitive
    return found.filter((f) => f.name === name);
  }

  /** Delete by ID; false when it is already gone. */
  async function deleteById(id, what) {
    const response = await drive.send("DELETE", `${API}/files/${encodeURIComponent(id)}`);
    if (response.ok) return true;
    if (response.status === 404) return false;
    throw await drive.failure(response, what);
  }

  /**
   * Delete everything below a folder in a listing at hand, the deepest first. Only for
   * strays: a folder that is deleted takes its contents along by itself (a moment later).
   * @param {Array<object>} known  every file below, from one listing
   */
  async function removeBelowListed(folderId, known) {
    const byParent = new Map();
    for (const f of known) {
      const parent = f.parents?.[0];
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(f);
    }
    const levels = [];
    let current = [folderId];
    while (current.length > 0) {
      const files = current.flatMap((id) => byParent.get(id) ?? []);
      if (files.length > 0) levels.push(files);
      current = files.filter(isFolder).map((f) => f.id);
    }
    for (let i = levels.length - 1; i >= 0; i--) {
      await runInBatches(levels[i], 6, (f) => deleteById(f.id, "Delete a file below a folder"));
      for (const f of levels[i]) noteGone(f.id, null);
    }
  }

  async function moveFile(id, fromId, toId) {
    const params = new URLSearchParams({ addParents: toId, removeParents: fromId, fields: "id" });
    const response = await drive.send("PATCH", `${API}/files/${encodeURIComponent(id)}?${params}`, {
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    if (!response.ok && response.status !== 404) throw await drive.failure(response, "Move a file");
  }

  /** Remove the duplicate that lost: a folder's contents go to the winner first. Best effort. */
  async function removeLoser(loser, winner, contentsOf = childrenOf) {
    try {
      if (isFolder(loser)) {
        for (const child of await contentsOf(loser.id))
          await moveFile(child.id, loser.id, winner.id);
      }
      const response = await drive.send("DELETE", `${API}/files/${encodeURIComponent(loser.id)}`);
      if (!response.ok && response.status !== 404) {
        throw await drive.failure(response, "Delete a duplicate");
      }
    } catch (error) {
      if (error?.code === "reauth_required" || error?.name === "AuthError") throw error;
      // A duplicate that cannot be removed now is found again by the next listing
    } finally {
      forgetId(loser.id);
      noteGone(loser.id, null);
    }
  }

  /**
   * Of files with one name and kind in one folder, the one that stays; the rest are removed.
   * @returns {Promise<object>} the winner
   */
  async function settle(candidates) {
    const sorted = [...candidates].sort(byAge);
    const [winner, ...losers] = sorted;
    for (const loser of losers) await removeLoser(loser, winner);
    return winner;
  }

  /** The file or folder of this name below a folder, or null. */
  async function findChild(parentId, name, kind) {
    const matches = (await namedIn(parentId, name)).filter(
      (f) => kind === "any" || (kind === "folder") === isFolder(f),
    );
    if (matches.length === 0) return null;
    return matches.length === 1 ? matches[0] : settle(matches);
  }

  // ─── folders ───────────────────────────────────────────────────────────────
  /** @param {string} rel  the path, which keys the ID of this create */
  async function createFolderNode(parentId, name, rel = name) {
    const id = await idForCreate(rel);
    const response = await drive.send("POST", `${API}/files?fields=${FILE_FIELDS}`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, name, mimeType: FOLDER, parents: [parentId] }),
    });
    if (response.status === 404) return null; // the parent is gone
    // 409: an earlier try went through (its answer was lost)
    const folder =
      response.status === 409 ? await getMeta(id) : await json(response, `Create folder ${name}`);
    pendingIds.delete(rel);
    return folder;
  }

  async function ensureRoot() {
    if (engineRootId) return engineRootId;
    const response = await drive.send("GET", `${API}/files/appDataFolder?fields=id`);
    rootId = (await json(response, "Drive app data folder")).id;
    if (!baseFolder) {
      engineRootId = rootId;
      return engineRootId;
    }
    const existing = await findChild(rootId, baseFolder, "folder");
    const folder = existing ?? (await createFolderNode(rootId, baseFolder, `${baseFolder}/`));
    if (!folder) throw new Error(`Could not create the folder ${baseFolder}`);
    engineRootId = folder.id;
    return engineRootId;
  }

  /** The ID of a folder, which must exist (409 otherwise). Looked at again after a while, by ID. */
  async function folderId(rel) {
    if (rel === "") return ensureRoot();
    const known = folderIds.get(rel);
    if (known && known.until > now()) return known.id;
    // The parent first: a folder can be alive by ID while the folder above it is gone (a delete
    // leaves what was in the folder behind), and then this path no longer exists
    const parentId = await folderId(parentOf(rel));
    if (known) {
      const meta = await getMeta(known.id);
      if (meta && isFolder(meta) && meta.parents?.includes(parentId)) {
        folderIds.set(rel, { id: known.id, until: now() + folderTtlMs });
        return known.id;
      }
      forgetRel(rel);
    }
    const found = await findChild(parentId, nameOf(rel), "folder");
    if (!found) throw statusError(409, `The folder ${rel} does not exist`);
    folderIds.set(rel, { id: found.id, until: now() + folderTtlMs });
    return found.id;
  }

  /** The folder's ID, or null when it is not there (an answer, not a failure). */
  async function folderIdOrNull(rel) {
    try {
      return await folderId(rel);
    } catch (error) {
      if (error?.status === 409) return null;
      throw error;
    }
  }

  // ─── files ─────────────────────────────────────────────────────────────────
  /** The file at a path as Drive has it now (by ID), or null. Cached IDs are checked, not trusted. */
  async function currentFile(rel, parentId) {
    const cached = fileIds.get(rel);
    if (cached) {
      const meta = await getMeta(cached);
      if (meta && !isFolder(meta) && meta.parents?.includes(parentId)) return meta;
      fileIds.delete(rel);
    }
    const found = await findChild(parentId, nameOf(rel), "file");
    if (!found) return null;
    const meta = await getMeta(found.id); // the listing may be behind
    if (meta && !isFolder(meta) && meta.parents?.includes(parentId)) {
      fileIds.set(rel, meta.id);
      return meta;
    }
    return null;
  }

  /**
   * The file at a path: from what is known (listings, own writes) where that is enough, from
   * Drive where it is not.
   *  - A file in the index is used as it is (one request saved: the lookup by name).
   *  - A file missing from an index of a recent listing of its folder is not there (the
   *    lookup is saved as well).
   *  - `authoritative` (a conditional write: ifMatch / requireAbsent) is for the cases where
   *    a stale answer would lose someone's change: Drive is asked, by ID if the file is known.
   * @returns {Promise<{id: string, md5Checksum?: string, size?: string|number, fromIndex?: boolean}|null>}
   */
  async function locate(rel, parentId, { authoritative = false } = {}) {
    const entry = indexed(rel);
    if (entry && !authoritative) {
      return { id: entry.id, md5Checksum: entry.md5, size: entry.size, fromIndex: true };
    }
    if (entry) {
      const meta = await getMeta(entry.id); // current, by ID
      if (meta && !isFolder(meta) && meta.parents?.includes(parentId)) {
        noteIndexed(rel, meta);
        return meta;
      }
      index.delete(rel); // gone, or not what it was: look by name
    } else if (!authoritative && listedRecently(parentOf(rel))) {
      return null; // listed a moment ago, and not in it
    }
    const meta = await currentFile(rel, parentId);
    if (meta) noteIndexed(rel, meta);
    return meta;
  }

  const asRemoteItem = (basePath, file) => ({
    name: file.name,
    path: `${trimSlash(basePath)}/${file.name}`,
    isCollection: isFolder(file),
    lastModified: Date.parse(file.modifiedTime) || null,
    etag: file.md5Checksum,
    size: file.size === undefined ? undefined : Number(file.size),
  });

  // ─── writing ───────────────────────────────────────────────────────────────
  const GONE = Symbol("gone");
  const EXISTS = Symbol("exists"); // a create with an ID that is already taken: an earlier try went through

  /** One multipart request: the metadata and the content together. */
  async function multipartPut({ id, meta, bytes, mimeType, what }) {
    const { body, contentType } = multipartBody(meta, bytes, mimeType);
    const url = id
      ? `${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=multipart&fields=${FILE_FIELDS}`
      : `${UPLOAD}/files?uploadType=multipart&fields=${FILE_FIELDS}`;
    const response = await drive.send(id ? "PATCH" : "POST", url, {
      headers: { "Content-Type": contentType },
      body,
    });
    return answerOfUpload(response, { id, meta, what });
  }

  /** The chunks of a large file, through a session URI (which needs no login header). */
  function resumablePut({ id, meta, blob, mimeType, what }) {
    return enqueueSession(async () => {
      const url = id
        ? `${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=resumable&fields=${FILE_FIELDS}`
        : `${UPLOAD}/files?uploadType=resumable&fields=${FILE_FIELDS}`;
      const start = await drive.send(id ? "PATCH" : "POST", url, {
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": mimeType,
          "X-Upload-Content-Length": String(blob.size),
        },
        body: JSON.stringify(meta),
      });
      if (start.status === 404 || start.status === 409) {
        return answerOfUpload(start, { id, meta, what });
      }
      if (!start.ok) throw await drive.failure(start, `Start upload of ${what}`);
      const location = start.headers.get("Location");
      if (!location) throw new Error(`Upload of ${what}: Google gave no upload address`);

      const total = blob.size;
      let offset = 0;
      let stalls = 0;
      while (true) {
        const end = Math.min(offset + sessionChunk, total);
        const response = await drive.send("PUT", location, {
          auth: false,
          headers: { "Content-Range": `bytes ${offset}-${Math.max(end - 1, 0)}/${total}` },
          body: blob.slice(offset, end),
        });
        if (response.status === 308) {
          // Google says how much it has (Range: bytes=0-N), which can be less than was sent
          const received = /^bytes=0-(\d+)$/.exec(response.headers.get("Range") ?? "");
          const next = received ? Number(received[1]) + 1 : 0;
          stalls = next > offset ? 0 : stalls + 1;
          // Nothing more to send, or no progress: give up instead of asking forever
          if (next >= total || stalls > 3) {
            throw new Error(
              `Upload of ${what} did not complete (Google answered 308 at ${next}/${total})`,
            );
          }
          offset = next;
          continue;
        }
        if (response.ok) return response.json();
        throw await drive.failure(response, `Upload chunk of ${what}`);
      }
    });
  }

  /** What an upload answer means: the file, GONE (the file to update, or the folder to create in, is not there) or EXISTS. */
  async function answerOfUpload(response, { id, meta, what }) {
    if (response.status === 404) return GONE;
    if (response.status === 409 && !id && meta.id) return EXISTS;
    if (!response.ok) throw await drive.failure(response, `Upload ${what}`);
    return response.json();
  }

  async function putContent({ rel, parentId, existing, content, mtime }) {
    const isBlob = typeof Blob !== "undefined" && content instanceof Blob;
    const mimeType =
      (isBlob && content.type) || (isBlob ? "application/octet-stream" : "application/json");
    const size = isBlob ? content.size : encoder.encode(content).length;
    const modifiedTime =
      mtime === undefined || mtime === null ? undefined : new Date(mtime).toISOString();
    const big = size > chunkSize;
    const blob = big ? (isBlob ? content : new Blob([content])) : null;
    const bytes = big ? null : isBlob ? await blobBytes(content) : encoder.encode(content);

    async function send(id) {
      const meta = id
        ? { ...(modifiedTime ? { modifiedTime } : {}) }
        : {
            id: await idForCreate(rel),
            name: nameOf(rel),
            parents: [parentId],
            ...(modifiedTime ? { modifiedTime } : {}),
          };
      return big
        ? resumablePut({ id, meta, blob, mimeType, what: rel })
        : multipartPut({ id, meta, bytes, mimeType, what: rel });
    }

    let file = existing ? await send(existing.id) : GONE;
    if (file === GONE) {
      // No file yet, or it was deleted since: create it
      if (existing) fileIds.delete(rel);
      file = await send(null);
      if (file === EXISTS) {
        // An earlier create of this file went through and its answer was lost: this content goes on top
        const earlier = await getMeta(pendingIds.get(rel));
        if (earlier) file = await send(earlier.id);
        else {
          pendingIds.delete(rel); // the ID is taken by a file that was deleted since
          file = await send(null);
        }
        if (file === EXISTS) throw new Error(`Upload ${rel}: Google refused a new file ID twice`);
      }
      if (file === GONE) {
        // The folder is gone, taking this path with it
        forgetId(parentId);
        throw statusError(409, `The folder of ${rel} does not exist`);
      }
    }
    pendingIds.delete(rel);
    noteWritten(rel, file);
    return file;
  }

  // ─── listing ───────────────────────────────────────────────────────────────
  /** The default notion of "the same": one name and kind below one folder. */
  const siblingKey = (file) => `${file.parents?.[0]}/${isFolder(file) ? "d" : "f"}/${file.name}`;

  /** Of the same-named the oldest stays. Returns what stays and what is to go. */
  function collapse(files, keyOf = siblingKey) {
    const groups = new Map();
    for (const file of files) {
      const key = keyOf(file);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(file);
    }
    const kept = [];
    const losers = [];
    for (const group of groups.values()) {
      const [winner, ...rest] = [...group].sort(byAge);
      kept.push(winner);
      for (const loser of rest) losers.push({ loser, winner });
    }
    return { kept, losers };
  }

  /**
   * A listing with what this provider wrote and deleted laid over it (the index lags). A file
   * of its own that the listing does not show is only added after Drive confirmed it by ID
   * (a read by ID is current): another device may have deleted it since, and the listing is
   * then right.
   */
  async function overlay(files, inScope) {
    prune();
    const out = files.filter((f) => !gone.has(f.id));
    const byId = new Map(out.map((f) => [f.id, f]));
    const unlisted = [];
    for (const entry of recent.values()) {
      if (!inScope(entry)) continue;
      const listed = byId.get(entry.file.id);
      if (!listed) unlisted.push(entry);
      else if (Number(listed.version) < Number(entry.file.version)) {
        out[out.indexOf(listed)] = entry.file;
      }
    }
    await runInBatches(unlisted, 6, async (entry) => {
      const current = await getMeta(entry.file.id);
      if (!current) {
        recent.delete(entry.file.id); // deleted since, by someone else
        return;
      }
      // as Drive has it now, which may be newer than what was written here
      entry.file = current;
      out.push(current);
    });
    return out;
  }

  async function level(path) {
    const rel = relOf(path);
    const id = await folderIdOrNull(rel);
    if (!id) return [];
    const listed = await overlay(await childrenOf(id), (entry) => entry.file.parents?.[0] === id);
    const { kept, losers } = collapse(listed);
    for (const { loser, winner } of losers) await removeLoser(loser, winner);
    const prefix = rel ? `${rel}/` : "";
    // What this listing shows of the folder replaces what was known of it
    for (const key of [...index.keys()]) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes("/")) index.delete(key);
    }
    for (const file of kept) {
      if (isFolder(file)) {
        folderIds.set(`${prefix}${file.name}`, { id: file.id, until: now() + folderTtlMs });
      } else noteIndexed(`${prefix}${file.name}`, file);
    }
    listedAt.levels.set(rel, now());
    return kept;
  }

  /**
   * Every file below the engine root from one listing of the whole space.
   * `missing` holds the parents the listing does not contain: deleted ones (their children are
   * orphans) or ones the index does not show yet. `orphanParents` are those known to be deleted.
   * @returns {{ placed: Array<{rel: string, file: object}>, missing: Set<string> }}
   */
  function treeFrom(all, engineRoot, orphanParents = new Set()) {
    const byId = new Map(all.map((f) => [f.id, f]));
    const OUTSIDE = Symbol("outside");
    const MISSING = Symbol("missing");
    const memo = new Map();
    const missing = new Set();
    const relFor = (file) => {
      if (memo.has(file.id)) return memo.get(file.id);
      const parentId = file.parents?.[0];
      let rel;
      if (parentId === engineRoot) rel = file.name;
      else if (parentId === rootId || parentId === undefined) rel = OUTSIDE;
      else {
        const parent = byId.get(parentId);
        if (parent) {
          const parentRel = relFor(parent);
          rel = typeof parentRel === "string" ? `${parentRel}/${file.name}` : parentRel;
        } else if (gone.has(parentId) || orphanParents.has(parentId)) rel = OUTSIDE;
        else {
          missing.add(parentId);
          rel = MISSING;
        }
      }
      memo.set(file.id, rel);
      return rel;
    };
    const placed = [];
    for (const file of all) {
      const rel = relFor(file);
      if (typeof rel === "string") placed.push({ rel, file });
    }
    return { placed, missing };
  }

  /**
   * Of the parents a listing misses, those that are really gone (a read by ID is current, the
   * listing may lag). Their children are orphans.
   */
  async function deletedParents(missing) {
    const deleted = new Set();
    await runInBatches([...missing], 6, async (id) => {
      if (!(await getMeta(id))) deleted.add(id);
    });
    return deleted;
  }

  /** Remove orphans (and what hangs below them) found in a listing. Best effort. */
  async function removeOrphans(all, orphanParents) {
    try {
      for (const file of all.filter((f) => orphanParents.has(f.parents?.[0]))) {
        if (isFolder(file)) await removeBelowListed(file.id, all);
        await deleteById(file.id, "Delete an orphan");
        noteGone(file.id, null);
      }
    } catch (error) {
      if (error?.code === "reauth_required" || error?.name === "AuthError") throw error;
      // Found again by the next listing
    }
  }

  async function treeByWalking(rootRel, rootFolder) {
    const placed = [];
    let folders = [{ rel: rootRel, id: rootFolder }];
    while (folders.length > 0) {
      const lists = await Promise.all(folders.map((f) => childrenOf(f.id)));
      const next = [];
      lists.forEach((files, i) => {
        for (const file of files) {
          const rel = folders[i].rel ? `${folders[i].rel}/${file.name}` : file.name;
          placed.push({ rel, file });
          if (isFolder(file)) next.push({ rel, id: file.id });
        }
      });
      folders = next;
    }
    return placed;
  }

  return {
    id: "googledrive",
    capabilities: {
      sharing: false,
      liveSync: false,
      conditionalWrite: false, // ifMatch / requireAbsent are checked first, not enforced by Drive
      strongEtag: true, // md5Checksum of the content
      mtimeControl: true, // modifiedTime can be written
      deltaListing: false,
      resumableUpload: true,
      retriesTransient: true,
    },

    ...(baseFolder
      ? {
          /** Delete the folder this provider works in (for tests on the real service). */
          async destroyBaseFolder() {
            const id = await ensureRoot();
            folderIds.clear();
            fileIds.clear();
            recent.clear();
            engineRootId = null;
            const response = await drive.send("DELETE", `${API}/files/${encodeURIComponent(id)}`);
            if (!response.ok && response.status !== 404) {
              throw await drive.failure(response, `Delete ${baseFolder}`);
            }
          },
        }
      : {}),

    isAuthenticated: () => tokenStore.isSignedIn(),
    disconnect: () => tokenStore.signOut(),
    async getUserId() {
      if (!(await tokenStore.isSignedIn())) return null;
      // The opaque account id, not the email: this lands in the note files
      return (await tokenStore.getAccount())?.id ?? null;
    },

    async read(path, { binary = false, reserve = null } = {}) {
      const rel = relOf(path);
      const parentId = await folderIdOrNull(parentOf(rel));
      if (!parentId) return { content: null, etag: null };

      /** The content of a file, or null when Drive no longer has it. */
      const download = async (meta) => {
        const release = binary && reserve ? await reserve(Number(meta.size ?? 0)) : null;
        try {
          const response = await drive.send(
            "GET",
            `${API}/files/${encodeURIComponent(meta.id)}?alt=media`,
          );
          if (response.status === 404) {
            release?.();
            return null;
          }
          if (!response.ok) throw await drive.failure(response, `Download ${rel}`);
          const content = binary ? await response.blob() : await response.text();
          return {
            content,
            etag: meta.md5Checksum,
            ...(release ? { releaseBudget: release } : {}),
          };
        } catch (error) {
          release?.();
          throw error;
        }
      };

      // The metadata first (from the listing, or from Drive), the download second: if the file
      // changes in between, the etag is older than the content, and the next sync simply looks again.
      let meta = await locate(rel, parentId);
      if (!meta) return { content: null, etag: null };
      let result = await download(meta);
      if (!result && meta.fromIndex) {
        // What was known is out of date (deleted since): ask Drive properly, once
        index.delete(rel);
        meta = await currentFile(rel, parentId);
        if (meta) {
          noteIndexed(rel, meta);
          result = await download(meta);
        }
      }
      if (!result) {
        forgetRel(rel);
        return { content: null, etag: null };
      }
      return result;
    },

    async write(path, content, { ifMatch = null, requireAbsent = false, mtime } = {}) {
      const rel = relOf(path);
      if (rel === "") throw new Error("The app data folder cannot be written as a file");
      const parentId = await folderId(parentOf(rel)); // 409 when it is not there
      // Drive cannot do the conditions itself: look first (a small race remains). Without a
      // condition, what a listing showed is enough.
      const existing = await locate(rel, parentId, {
        authoritative: requireAbsent || Boolean(ifMatch),
      });
      if (requireAbsent && existing) {
        throw statusError(412, `Upload conflict (412) for ${rel}: the file already exists`);
      }
      if (ifMatch && existing?.md5Checksum !== ifMatch) {
        throw statusError(412, `Upload conflict (412) for ${rel}: the file is not as expected`);
      }
      return (await putContent({ rel, parentId, existing, content, mtime })).md5Checksum;
    },

    async remove(path) {
      const rel = relOf(path);
      if (rel === "") throw new Error("The app data folder cannot be removed");
      const parentId = await folderIdOrNull(parentOf(rel));
      if (!parentId) return true;
      const remove = (id) => deleteById(id, `Delete ${rel}`);
      const known = folderIds.get(rel)?.id ?? fileIds.get(rel);
      if (known && (await remove(known))) {
        noteGone(known, rel);
      } else {
        // Not known, or the known ID was stale: every match by name goes
        for (const file of await namedIn(parentId, nameOf(rel))) {
          if (await remove(file.id)) noteGone(file.id, rel);
        }
      }
      forgetRel(rel);
      return true;
    },

    async mkdir(path) {
      if (path === "/") return true;
      const rel = relOf(path);
      if (rel === "") {
        await ensureRoot();
        return true;
      }
      const known = folderIds.get(rel);
      if (known && known.until > now()) return true;
      const parentId = await folderId(parentOf(rel)); // 409 when it is not there
      const existing = await findChild(parentId, nameOf(rel), "folder");
      if (existing) {
        folderIds.set(rel, { id: existing.id, until: now() + folderTtlMs });
        return true;
      }
      const created = await createFolderNode(parentId, nameOf(rel), rel);
      if (!created) {
        forgetId(parentId);
        throw statusError(409, `The folder of ${rel} does not exist`);
      }
      noteWritten(rel, created);
      return true;
    },

    async list(path) {
      return (await level(path)).filter((f) => !isFolder(f)).map((f) => asRemoteItem(path, f));
    },

    async listFolders(path) {
      return (await level(path)).filter(isFolder).map((f) => asRemoteItem(path, f));
    },

    async listTree(root) {
      const rootRel = relOf(root);
      const rootFolder = await folderIdOrNull(rootRel);
      if (!rootFolder) return [];
      const engineRoot = await ensureRoot();

      // One listing of the whole app data folder (a request per 1000 files) instead of one per folder
      const all = await listAll("trashed = false", "List all files");
      let tree = treeFrom(all, engineRoot);
      if (tree.missing.size > 0) {
        // A parent that is not in the listing: deleted (then these are orphans, from a delete
        // that left them behind) or not shown by the index yet (then nothing is touched)
        const orphanParents = await deletedParents(tree.missing);
        if (orphanParents.size > 0) {
          tree = treeFrom(all, engineRoot, orphanParents);
          await removeOrphans(all, orphanParents);
        }
      }
      const placed = tree.missing.size > 0 ? await treeByWalking("", engineRoot) : tree.placed;

      // What this provider wrote or deleted lies over the listing; then same-named siblings are settled
      const listed = await overlay(
        placed.map((p) => p.file),
        (entry) => entry.rel === rootRel || entry.rel.startsWith(rootRel ? `${rootRel}/` : ""),
      );
      const relById = new Map(placed.map((p) => [p.file.id, p.rel]));
      for (const entry of recent.values()) {
        if (!relById.has(entry.file.id)) relById.set(entry.file.id, entry.rel);
      }
      // The children of a duplicate folder have the path of the winner's: group by path
      const { kept, losers } = collapse(
        listed.filter((f) => relById.has(f.id)),
        (f) => `${relById.get(f.id)}/${isFolder(f) ? "d" : "f"}`,
      );
      if (losers.length > 0) {
        const contentsOf = async (id) => all.filter((f) => f.parents?.[0] === id);
        for (const { loser, winner } of losers) await removeLoser(loser, winner, contentsOf);
      }

      const prefix = rootRel ? `${rootRel}/` : "";
      const files = [];
      // The whole tree was listed: what it shows replaces everything known of the files
      index.clear();
      listedAt.tree = now();
      listedAt.levels.clear();
      for (const file of kept) {
        const rel = relById.get(file.id);
        if (rel === undefined) continue;
        if (isFolder(file)) {
          folderIds.set(rel, { id: file.id, until: now() + folderTtlMs });
          continue;
        }
        noteIndexed(rel, file);
        if (!rel.startsWith(prefix)) continue;
        const dir = parentOf(rel);
        files.push(asRemoteItem(dir ? `${ENGINE_ROOT}/${dir}` : ENGINE_ROOT, file));
      }
      return files;
    },

    async etagOf(path) {
      const rel = relOf(path);
      const parentId = await folderIdOrNull(parentOf(rel));
      if (!parentId) return null;
      return (await locate(rel, parentId))?.md5Checksum ?? null;
    },
  };
}
