/**
 * The Nextcloud SyncProvider: WebDAV against the user's files.
 *
 * Moved out of nextcloudSync.js (the sync engine) so that the engine talks to
 * the server only through the SyncProvider interface. The code is the engine's
 * former transport, unchanged, apart from two parameters that used to be
 * module-level state: the chunk size (a test can use a small one) and `reserve`
 * (the engine owns the in-flight media byte budget).
 *
 * Contract: ../SyncProvider.js, checked by ../__contract__/providerContract.js.
 */

import { fetch as _fetch } from "@tauri-apps/plugin-http";
import { createDavOps as createSharingDavOps, OWNER_PROPFIND_BODY } from "../../sharing/davOps.js";
import { isForeignGuardActive } from "../../sharing/enabled.js";
import { davHrefToPath, encodeDavPath, isPathWithin, ROOT_FOLDER } from "../../storagePaths.js";
import { SharedRootMissingError } from "../SyncProvider.js";
import { runInBatches, trimSlash } from "../utils.js";
import {
  clearCredentials,
  getCurrentUserId,
  getCurrentUserIdentity,
  getDavAccount,
  isAuthenticated,
} from "./nextcloudAuth.js";

/**
 * Create a folder in Nextcloud using WebDAV
 */
async function createFolder(path) {
  const { authHeader, fileUrl } = await getDavAccount();

  const response = await _fetch(fileUrl(path), {
    method: "MKCOL",
    headers: {
      Authorization: authHeader,
      "OCS-APIRequest": "true",
    },
  });

  if (response.status === 405) {
    // Folder already exists
    return true;
  }

  if (!response.ok && response.status !== 201) {
    throw new Error(`Failed to create folder: ${response.status} ${response.statusText}`);
  }

  return true;
}

// Above this size, a Blob body is uploaded via Nextcloud's chunked-upload
// endpoint instead of a single PUT.
//
// This is NOT a network optimisation — it is a hard memory constraint imposed by
// the Tauri HTTP plugin. `@tauri-apps/plugin-http`'s fetch cannot stream a body:
// it does `Array.from(new Uint8Array(await req.arrayBuffer()))` and passes the
// result through the JSON IPC bridge to Rust. Every byte becomes a boxed JS
// number (~8 bytes) and then ~4 more bytes of JSON text, so a single PUT costs
// roughly 12x the file size in transient allocation — a 120MB PDF (a scanned
// 1500-page book) peaks over 1.3GB and the Android WebView renderer is
// OOM-killed by the kernel. There is no JS exception to catch: the app vanishes
// mid-sync, and because the upload never completes the note stays synced=false
// and crashes again on the next sync, including at app start.
//
// The native WebView fetch would stream this correctly but is unusable here:
// WebDAV requests to the Nextcloud host are cross-origin and blocked by CORS.
// So the only lever from JS is to keep each individual body small; chunking is
// the fix, and a byte budget (as used for downloads) is not — that bounds
// concurrent files, while this blowup is per-file and happens with just one.
export const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;

/**
 * Upload a large Blob via Nextcloud's chunked-upload endpoint.
 *
 * Three plain WebDAV verbs against /remote.php/dav/uploads/{user}/{uploadId}/:
 *   MKCOL  the session directory
 *   PUT    each chunk, named by its 1-based index
 *   MOVE   .file to the destination, which assembles the chunks server-side
 *
 * Chunks are sent SEQUENTIALLY on purpose. Uploading them in parallel would put
 * several chunks through the IPC marshalling above at once and reintroduce the
 * very memory spike this exists to avoid.
 *
 * Not resumable: on failure the session directory is deleted and the error
 * propagates, leaving the note synced=false so the ordinary retry starts over.
 * Cross-restart resume is real complexity for a rare case, so it is out of scope.
 */
async function uploadFileChunked(path, blob, mtime = null, chunkSize = DEFAULT_CHUNK_SIZE) {
  const { authHeader, fileUrl, uploadUrl } = await getDavAccount();

  // Session-directory name only — never persisted, so a timestamp plus random
  // suffix is enough to keep concurrent uploads from colliding.
  const uploadId = `noteberg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const uploadRoot = uploadUrl(uploadId);
  const destinationUrl = fileUrl(path);

  const mkcolResponse = await _fetch(uploadRoot, {
    method: "MKCOL",
    headers: { Authorization: authHeader, "OCS-APIRequest": "true" },
  });
  if (!mkcolResponse.ok && mkcolResponse.status !== 201) {
    throw new Error(
      `Failed to create chunked upload session: ${mkcolResponse.status} ${mkcolResponse.statusText}`,
    );
  }

  try {
    const totalChunks = Math.ceil(blob.size / chunkSize);
    for (let index = 0; index < totalChunks; index++) {
      const start = index * chunkSize;
      // blob.slice() is a view over the same underlying data — it does not copy
      // the payload, so only the sliced chunk is ever marshalled.
      const chunk = blob.slice(start, Math.min(start + chunkSize, blob.size));

      const chunkHeaders = {
        Authorization: authHeader,
        "Content-Type": "application/octet-stream",
        "Cache-Control": "no-cache",
      };
      // Raw bytes over IPC where the app can (putFileRaw); the HTTP plugin otherwise
      const sent = await putFileRaw(`/${uploadId}/${index + 1}`, chunk, chunkHeaders, {
        tree: "uploads",
      });
      const chunkResponse = sent
        ? { ok: sent.status >= 200 && sent.status < 300, status: sent.status, statusText: "" }
        : await _fetch(`${uploadRoot}/${index + 1}`, {
            method: "PUT",
            headers: chunkHeaders,
            body: chunk,
          });

      if (!chunkResponse.ok && chunkResponse.status !== 201 && chunkResponse.status !== 204) {
        throw new Error(
          `Failed to upload chunk ${index + 1}/${totalChunks}: ${chunkResponse.status} ${chunkResponse.statusText}`,
        );
      }
    }

    const moveHeaders = {
      Authorization: authHeader,
      Destination: destinationUrl,
      "OCS-APIRequest": "true",
    };
    // Carried on the MOVE rather than the chunk PUTs — the destination file only
    // comes into existence when the chunks are assembled.
    if (mtime) {
      moveHeaders["X-OC-Mtime"] = Math.floor(new Date(mtime).getTime() / 1000).toString();
    }

    const moveResponse = await _fetch(`${uploadRoot}/.file`, {
      method: "MOVE",
      headers: moveHeaders,
    });

    if (!moveResponse.ok && moveResponse.status !== 201 && moveResponse.status !== 204) {
      throw new Error(
        `Failed to assemble chunked upload: ${moveResponse.status} ${moveResponse.statusText}`,
      );
    }

    let newEtag = moveResponse.headers?.get("etag")?.replace(/"/g, "");
    if (!newEtag) {
      try {
        const headResponse = await _fetch(destinationUrl, {
          method: "HEAD",
          headers: { Authorization: authHeader },
        });
        if (headResponse.ok) {
          newEtag = headResponse.headers?.get("etag")?.replace(/"/g, "");
        }
      } catch (_e) {
        // Etag is optional for media uploads — callers of the Blob path ignore it.
      }
    }
    return newEtag;
  } catch (error) {
    // Best-effort cleanup so a failed session does not accumulate on the server.
    try {
      await _fetch(uploadRoot, {
        method: "DELETE",
        headers: { Authorization: authHeader },
      });
    } catch (_e) {
      // Cleanup failure must not mask the original upload error.
    }
    throw error;
  }
}

/**
 * Upload a file to Nextcloud using WebDAV
 * Uses X-OC-Mtime to set the modification time to match local file
 * @param {string|null} etag - If set, sent as If-Match so a concurrent remote
 *   change fails the upload (412) instead of being overwritten.
 * @param {boolean} options.requireAbsent - Send If-None-Match: * so the upload
 *   fails (412) if the file already exists (used for tombstone creation races).
 */
async function uploadFile(
  path,
  content,
  mtime = null,
  etag = null,
  { requireAbsent = false } = {},
  chunkSize = DEFAULT_CHUNK_SIZE,
) {
  const { authHeader, fileUrl } = await getDavAccount();

  // Large binaries go through the chunked endpoint (see DEFAULT_CHUNK_SIZE).
  // Only media uploads pass a Blob, and that call site passes no etag/mtime/
  // requireAbsent — the If-Match conflict handling below is JSON-only and stays
  // unreachable from here. Asserted rather than assumed: silently dropping an
  // If-Match would turn a conflict-detected upload into a blind overwrite.
  if (typeof Blob !== "undefined" && content instanceof Blob) {
    if (etag || requireAbsent) {
      throw new Error("uploadFile: If-Match/If-None-Match are not supported for Blob bodies");
    }
    if (content.size > chunkSize) {
      return uploadFileChunked(path, content, mtime, chunkSize);
    }
  }

  const webdavUrl = fileUrl(path);

  const headers = {
    Authorization: authHeader,
    // Every other caller uploads JSON; only media passes a Blob. Sending
    // application/json for binary media was harmless (WebDAV stores the bytes
    // either way) but wrong, and it misleads anything reading the file back.
    "Content-Type":
      typeof Blob !== "undefined" && content instanceof Blob
        ? content.type || "application/octet-stream"
        : "application/json",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };

  // Set modification time if provided (Nextcloud-specific header)
  if (mtime) {
    headers["X-OC-Mtime"] = Math.floor(new Date(mtime).getTime() / 1000).toString();
  }

  // Use ETag to prevent overwriting changes (If-Match)
  if (etag) {
    headers["If-Match"] = `"${etag}"`;
  } else if (requireAbsent) {
    headers["If-None-Match"] = "*";
  }

  // The body as raw bytes over IPC where the app can (putFileRaw); the HTTP
  // plugin otherwise
  const sent = await putFileRaw(path, content, headers);
  const response = sent
    ? null
    : await _fetch(webdavUrl, {
        method: "PUT",
        headers,
        body: content,
      });
  const status = sent ? sent.status : response.status;
  const ok = status >= 200 && status < 300;

  if (status === 412) {
    // Remote changed since our last sync. Do NOT force-overwrite — fail this
    // upload so the item stays synced=false and the next sync cycle downloads
    // the remote version, merges, and re-uploads.
    const err = new Error(`Upload conflict (412) for ${path} — remote changed since last sync`);
    err.status = 412;
    throw err;
  }

  if (!ok) {
    if (response) console.error("Upload error:", await response.text());
    const err = new Error(`Failed to upload file: ${status} ${response?.statusText ?? ""}`.trim());
    err.status = status;
    throw err;
  }

  let newEtag = sent ? sent.etag || undefined : response.headers.get("etag")?.replace(/"/g, "");

  // If ETag is missing (e.g. 204 response), try to fetch it via HEAD
  if (!newEtag && ok) {
    try {
      const headResponse = await _fetch(webdavUrl, {
        method: "HEAD",
        headers: {
          Authorization: headers.Authorization,
        },
      });
      newEtag = headResponse.headers.get("etag")?.replace(/"/g, "");
    } catch (e) {
      console.warn("Failed to fetch ETag after upload:", e);
    }
  }

  if (!newEtag) {
    throw new Error("Server did not return an ETag for the uploaded file");
  }

  return newEtag;
}

// Set once the app turns out not to have the raw upload command (an older
// build): every upload then goes through the HTTP plugin
let rawUploadUnavailable = false;

const IS_ANDROID = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);

async function toBytes(content) {
  return typeof content === "string"
    ? new TextEncoder().encode(content)
    : new Uint8Array(await content.arrayBuffer());
}

async function toBase64(content) {
  const blob = content instanceof Blob ? content : new Blob([content]);
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(",") + 1);
}

/**
 * PUT a body into the user's own Nextcloud files through the app's
 * `nc_put_file` command, which takes the body as raw bytes. The HTTP plugin
 * sends a body over IPC as a JSON array of numbers, one per byte: uploading a
 * 1.3 MB note blocked the main thread for about 1.5 s, while the user writes
 * (review P4). The command reads the server and the login from the stored
 * credentials itself; this side names only the path and the conditions.
 * @param {string} path - in the user's file tree
 * @param {string|Blob} content
 * @param {object} headers - the upload's headers as built for the plugin
 * @param {{tree?: "files"|"uploads"}} [options] - the user's files (default), or
 *   their chunked-upload area (`path` is then `/<session>/<n>`)
 * @returns {Promise<{status: number, etag: string|null}|null>} null when the
 *   command cannot be used here (not the app, an older build, credentials it
 *   cannot read): the caller uses the plugin then
 */
async function putFileRaw(path, content, headers, { tree = "files" } = {}) {
  if (rawUploadUnavailable) return null;
  if (typeof window === "undefined" || window.__TAURI_INTERNALS__ === undefined) return null;
  // Android's IPC cannot carry raw bytes (Tauri always uses postMessage there,
  // which JSON-encodes a typed array as one number per byte): send one base64
  // string instead, encoded natively by FileReader rather than in a JS loop
  const body = IS_ANDROID ? await toBase64(content) : await toBytes(content);
  const ipcHeaders = {
    // Encoded: IPC header values are ASCII, a shared folder's name need not be
    "x-nb-path": encodeDavPath(path),
    "x-nb-content-type": headers["Content-Type"],
    "x-nb-tree": tree,
  };
  if (headers["If-Match"]) ipcHeaders["x-nb-if-match"] = headers["If-Match"].replace(/"/g, "");
  if (headers["If-None-Match"]) ipcHeaders["x-nb-if-none-match"] = headers["If-None-Match"];
  if (headers["X-OC-Mtime"]) ipcHeaders["x-nb-mtime"] = headers["X-OC-Mtime"];
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke("nc_put_file", body, { headers: ipcHeaders });
  } catch (error) {
    const message = String(error?.message ?? error);
    // The command is not there, or cannot sign in: the plugin can still upload
    if (/not found|not allowed|not signed in|unreadable|not http|raw byte body/i.test(message)) {
      if (/not found|not allowed|raw byte body/i.test(message)) rawUploadUnavailable = true;
      console.warn("[Sync] Raw upload unavailable, using the HTTP plugin:", message);
      return null;
    }
    // The request itself failed (network): as any failed upload
    throw new Error(message);
  }
}

/**
 * Download a file from Nextcloud using WebDAV
 */
async function downloadFile(path, asBinary = false, reserve = null) {
  const { authHeader, fileUrl } = await getDavAccount();

  const response = await _fetch(fileUrl(path), {
    method: "GET",
    headers: {
      Authorization: authHeader,
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
  });

  if (response.status === 404) {
    return { content: null, etag: null };
  }

  if (!response.ok) {
    throw new Error(`Failed to download file: ${response.status} ${response.statusText}`);
  }

  if (asBinary) {
    // The in-flight byte budget is reserved from the advertised Content-Length
    // *before* the body is read, and held by the caller until the blob has been
    // persisted and dropped — reserving after the read would defeat the point.
    // A missing/!ok Content-Length reserves nothing rather than guessing, so an
    // unknown-length response still downloads instead of blocking the sync.
    const declared = Number.parseInt(response.headers.get("content-length") || "", 10);
    const reserveBytes = Number.isFinite(declared) && declared > 0 ? declared : 0;
    const release = reserve ? await reserve(reserveBytes) : () => {};
    try {
      // response.blob() rather than arrayBuffer(): the caller hands this straight
      // to saveFile, which stores a Blob as-is. Reading an ArrayBuffer here forced
      // a `new Blob([content])` copy at the call site and cost a second full-size
      // allocation of every media file — fatal on large PDFs on low-end Android.
      const content = await response.blob();
      const etag = response.headers.get("etag")?.replace(/"/g, "");
      return { content, etag, ...(reserve ? { releaseBudget: release } : {}) };
    } catch (e) {
      release();
      throw e;
    }
  }

  const content = await response.text();
  const etag = response.headers.get("etag")?.replace(/"/g, "");
  return { content, etag };
}

export { SharedRootMissingError };

/**
 * File operations on the user's own tree for the sharing module (root guard,
 * share discovery), over Basic auth through the Tauri client. Their semantics
 * are shared with the Nextcloud app build (sharing/davOps.js).
 * @returns {import("../../sharing/sharedRoots.js").DavOps}
 */
export function createDavOps() {
  return createSharingDavOps({
    async request(method, path, { headers = {}, body, destination } = {}) {
      const { authHeader, fileUrl } = await getDavAccount();
      return _fetch(fileUrl(path), {
        method,
        headers: {
          Authorization: authHeader,
          "Cache-Control": "no-cache",
          ...(destination ? { Destination: fileUrl(destination) } : {}),
          ...headers,
        },
        body,
      });
    },
    mkcol: async (path) => {
      await createFolder(path);
    },
  });
}

/**
 * Fetch the state of all files below `rootPath` (PROPFIND Depth: infinity)
 * Returns a flat list of all files with their ETags and modification times.
 *
 * @param {string} [rootPath] - ROOT_FOLDER for the own tree, or a shared notebook's base
 * @param {object} [options]
 * @param {boolean} [options.requireRoot] - a missing root throws SharedRootMissingError
 *   instead of reading as an empty tree (shared roots must never read as "empty")
 */
async function fetchRemoteState(rootPath = ROOT_FOLDER, { requireRoot = false } = {}) {
  const { authHeader, fileUrl } = await getDavAccount();

  const ownTree = rootPath === ROOT_FOLDER;
  const response = await _fetch(fileUrl(rootPath), {
    method: "PROPFIND",
    headers: {
      Authorization: authHeader,
      Depth: "infinity", // Get everything recursively
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      ...ownerBody(ownTree).headers,
    },
    body: ownerBody(ownTree).body,
  });

  if (response.status === 404) {
    if (requireRoot) throw new SharedRootMissingError(rootPath, 404);
    return []; // Root folder doesn't exist
  }

  // Stock Nextcloud ships with `dav.propfind.depth_infinity` disabled and answers
  // Depth: infinity with 400 — fall back to walking the tree with Depth: 1.
  if (response.status === 400 || response.status === 403 || response.status === 501) {
    console.warn(
      `[Sync] PROPFIND Depth: infinity rejected (${response.status}) — falling back to per-folder listing`,
    );
    return rootPath === ROOT_FOLDER
      ? fetchRemoteStateShallow()
      : walkNotebookRoot(rootPath, { requireRoot });
  }

  if (!response.ok) {
    throw new Error(`Failed to fetch remote state: ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  const allItems = parseWebDAVResponse(text, false); // false = don't include collections (folders)

  // Strip the DAV files prefix (whatever case the server reports the uid in) and
  // keep only what lies inside the root, compared by whole path segments.
  const items = allItems
    .map((item) => ({
      ...item,
      path: davHrefToPath(item.href), // e.g. /NoteBerg/notebooks/...
    }))
    .filter((item) => isPathWithin(item.path, rootPath));
  return ownTree ? await excludeForeign(items) : items;
}

/**
 * Ask which user owns each item. Only needed (and only sent) for the own tree
 * once sharing is on: anything below /NoteBerg that belongs to someone else is a
 * share mounted there, not this user's data.
 */
function ownerBody(ownTree) {
  return isForeignGuardActive() && ownTree
    ? { headers: { "Content-Type": "application/xml" }, body: OWNER_PROPFIND_BODY }
    : { headers: {}, body: undefined };
}

/** Items of the own tree that belong to another user (shares mounted inside it) are not ours to sync. */
async function excludeForeign(items) {
  if (!isForeignGuardActive()) return items;
  // Only a confirmed ID may declare items foreign: a guessed one that is wrong
  // would declare the whole own tree someone else's
  const { uid: currentUid, confirmed } = await getCurrentUserIdentity();
  const uid = confirmed ? currentUid.toLowerCase() : null;
  return items.filter((item) => !item.ownerId || !uid || item.ownerId.toLowerCase() === uid);
}

/**
 * List one notebook folder with Depth: 1 requests: its own files and its notes.
 * Media folders are intentionally NOT walked (see fetchRemoteStateShallow).
 * @param {string} base - the notebook folder, under the own tree or a shared mount
 */
async function walkNotebookRoot(base, { requireRoot = false } = {}) {
  const items = [];
  const addFiles = (folder, files) => {
    for (const f of files) items.push({ ...f, path: `${folder}/${f.name}` });
  };
  addFiles(base, await listFiles(base, { requireRoot }));
  addFiles(`${base}/notes`, await listFiles(`${base}/notes`));
  return items;
}

/**
 * Fallback for servers that reject PROPFIND Depth: infinity.
 * Walks the known folder layout with Depth: 1 requests:
 *   /NoteBerg/notebooks            → global tombstone + notebook folders
 *   /NoteBerg/notebooks/{id}       → _notebook.json, _tombstones.json
 *   /NoteBerg/notebooks/{id}/notes → note JSONs
 *   /NoteBerg/quickNotes           → quick note JSONs + tombstone
 * Media folders are intentionally NOT walked — downloadNoteMedia lists them on
 * demand for notes that are missing binaries. The only degradation is that the
 * missing-media check for *unchanged* notes is skipped in this mode.
 */
async function fetchRemoteStateShallow() {
  const items = [];
  const addFiles = (folder, files) => {
    for (const f of files) {
      items.push({ ...f, path: `${folder}/${f.name}` });
    }
  };

  const notebooksFolder = `${ROOT_FOLDER}/notebooks`;
  addFiles(notebooksFolder, await listFiles(notebooksFolder));

  const notebookFolders = await listFolders(notebooksFolder);
  await runInBatches(notebookFolders, 5, async (nb) => {
    items.push(...(await walkNotebookRoot(`${notebooksFolder}/${nb.name}`)));
  });

  const quickNotesFolder = `${ROOT_FOLDER}/quickNotes`;
  addFiles(quickNotesFolder, await listFiles(quickNotesFolder));

  return excludeForeign(items);
}

/**
 * List files in a folder using WebDAV PROPFIND
 */
async function listFiles(path, { requireRoot = false } = {}) {
  const { authHeader, fileUrl } = await getDavAccount();

  const owned = ownerBody(isPathWithin(path, ROOT_FOLDER));
  const response = await _fetch(fileUrl(path), {
    method: "PROPFIND",
    headers: {
      Authorization: authHeader,
      Depth: "1",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      ...owned.headers,
    },
    body: owned.body,
  });

  if (response.status === 404 || (requireRoot && response.status === 403)) {
    if (requireRoot) throw new SharedRootMissingError(path, response.status);
    return []; // Folder doesn't exist
  }

  if (!response.ok) {
    throw new Error(`Failed to list files: ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  return parseWebDAVResponse(text, false); // false = don't include collections (folders)
}

/**
 * The etag of one file on the server (a Depth:0 PROPFIND), or null when it is not there.
 * @param {string} path
 * @returns {Promise<string|null>}
 */
async function remoteFileEtag(path) {
  const { authHeader, fileUrl } = await getDavAccount();
  const response = await _fetch(fileUrl(path), {
    method: "PROPFIND",
    headers: {
      Authorization: authHeader,
      Depth: "0",
      "Content-Type": "application/xml",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
    body: `<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>`,
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Failed to look at ${path}: ${response.status}`);
  const xml = await response.text();
  const raw = xml.match(/<(?:[\w-]+:)?getetag[^>]*>([^<]*)</i)?.[1];
  if (!raw) {
    console.warn(
      `[LiveSync] No etag in the answer for ${path}: ${response.status} ${xml.slice(0, 300)}`,
    );
  }
  return raw
    ? raw
        .replace(/&quot;/g, "")
        .replace(/"/g, "")
        .trim() || null
    : null;
}

/**
 * List folders in a folder using WebDAV PROPFIND
 */
async function listFolders(path) {
  const { authHeader, fileUrl } = await getDavAccount();

  const owned = ownerBody(isPathWithin(path, ROOT_FOLDER));
  const response = await _fetch(fileUrl(path), {
    method: "PROPFIND",
    headers: {
      Authorization: authHeader,
      Depth: "1",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      ...owned.headers,
    },
    body: owned.body,
  });

  if (response.status === 404) {
    return []; // Folder doesn't exist
  }

  if (!response.ok) {
    throw new Error(`Failed to list folders: ${response.status} ${response.statusText}`);
  }

  const text = await response.text();
  const allItems = parseWebDAVResponse(text, true); // true = include collections

  // Filter to only return collections (folders)
  return allItems.filter((item) => item.isCollection);
}

/**
 * Extract the text content of the first occurrence of a namespaced XML tag
 * within a string block. Works without DOMParser (safe in Web Workers).
 */
function xmlText(block, localName) {
  // Match both namespace-prefixed (d:tag, D:tag) and unprefixed variants
  const re = new RegExp(`<[^:>]*:?${localName}[^>]*>([\\s\\S]*?)<\\/[^:>]*:?${localName}>`, "i");
  return block.match(re)?.[1]?.trim() ?? null;
}

/**
 * Parse WebDAV XML response without DOMParser (compatible with Web Workers).
 * Splits on <d:response> blocks and extracts the fields we need via lightweight regex.
 */
function parseWebDAVResponse(rawXml, includeCollections = false) {
  const files = [];

  // Split into per-resource blocks. Handle both prefixed (d:response) and unprefixed.
  const responseBlocks = rawXml.split(/<\/?[^:>]*:?response>/i).filter((_, i) => i % 2 === 1);

  for (let i = 0; i < responseBlocks.length; i++) {
    const block = responseBlocks[i];

    const href = xmlText(block, "href");
    if (!href) continue;

    const resourceTypeBlock =
      block.match(/<[^:>]*:?resourcetype[^>]*>([\s\S]*?)<\/[^:>]*:?resourcetype>/i)?.[1] ?? "";
    const isCollection = /<[^:>]*:?collection[^>]*\/?>/i.test(resourceTypeBlock);
    const lastModified = xmlText(block, "getlastmodified");
    const etag = xmlText(block, "getetag");
    // Only present when the request asked for it (see ownerBody)
    const ownerId = xmlText(block, "owner-id");

    // Extract filename/foldername from href
    const name = decodeURIComponent(
      href
        .split("/")
        .filter((p) => p)
        .pop(),
    );

    // Skip if it's a collection and we don't want collections
    if (isCollection && !includeCollections) {
      continue;
    }

    // Skip the parent directory (empty name or just the path itself)
    if (!name || (href.endsWith("/") && i === 0)) {
      continue;
    }

    files.push({
      name,
      href,
      isCollection,
      lastModified: lastModified ? new Date(lastModified).getTime() : null,
      etag: etag?.replace(/&quot;/g, "").replace(/"/g, ""),
      ownerId,
    });
  }

  return files;
}

/**
 * Delete a file from Nextcloud using WebDAV
 */
async function deleteFile(path) {
  const { authHeader, fileUrl } = await getDavAccount();

  const response = await _fetch(fileUrl(path), {
    method: "DELETE",
    headers: {
      Authorization: authHeader,
    },
  });

  if (response.status === 404) {
    return true; // File doesn't exist, consider it deleted
  }

  if (!response.ok && response.status !== 204) {
    throw new Error(`Failed to delete file: ${response.status} ${response.statusText}`);
  }

  return true;
}

/**
 * @param {{ chunkSize?: number }} [options]  uploads above this many bytes use the
 *   chunked-upload endpoint (default 8 MiB)
 * @returns {import("../SyncProvider.js").SyncProvider}
 */
export function createNextcloudProvider({ chunkSize = DEFAULT_CHUNK_SIZE } = {}) {
  return {
    id: "nextcloud",
    capabilities: {
      sharing: true,
      liveSync: true,
      conditionalWrite: true,
      // Nextcloud can report alternating etags for an unchanged file
      strongEtag: false,
      mtimeControl: true,
      deltaListing: false,
      resumableUpload: false,
      retriesTransient: false,
    },

    isAuthenticated,
    disconnect: clearCredentials,
    getUserId: getCurrentUserId,

    read: (path, { binary = false, reserve = null } = {}) => downloadFile(path, binary, reserve),

    write: (path, content, { mtime = null, ifMatch = null, requireAbsent = false } = {}) =>
      uploadFile(path, content, mtime, ifMatch, { requireAbsent }, chunkSize),

    remove: deleteFile,
    mkdir: createFolder,

    list: async (path, options) => {
      const base = trimSlash(path);
      return (await listFiles(path, options)).map((item) => ({
        ...item,
        path: `${base}/${item.name}`,
      }));
    },

    listFolders: async (path) => {
      const base = trimSlash(path);
      return (await listFolders(path)).map((item) => ({ ...item, path: `${base}/${item.name}` }));
    },

    listTree: fetchRemoteState,
    etagOf: remoteFileEtag,
  };
}
