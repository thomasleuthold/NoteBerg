/**
 * src/modules/__fixtures__/mockGraphServer.js
 * A stateful mock of Microsoft Graph (OneDrive app folder) and of Microsoft's
 * OAuth token endpoint, for the OneDrive provider tests.
 *
 * Drive it with `wireGraphServer(fetchMock, server)` after
 * `vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }))`.
 *
 * What it reproduces is either SEEN on the real service (the spike, 2026-11-23,
 * personal account, Windows and Android) or DOCUMENTED by Microsoft; both are
 * pinned in mockGraphServer.test.js. Seen: etag `"{GUID},N"`, a PUT creates the
 * parent folders (201 new, 200 replaced), a wrong If-Match gives 412, the app
 * folder is /drive/root:/Apps/NoteBerg, the token endpoint refuses a request that
 * carries an Origin header (AADSTS90023), refresh tokens rotate, expires_in 3599.
 *
 * Paths here are relative to the app folder: "notebooks/nb1/notes/a.json".
 * Names are case-insensitive, as on OneDrive, and keep the case they were first
 * written with.
 */

import { base64url, blobBytes } from "../sync_providers/utils.js";

const GRAPH_HOST = "graph.microsoft.com";
const LOGIN_HOST = "login.microsoftonline.com";
const DOWNLOAD_HOST = "download.example";
const UPLOAD_HOST = "upload.example";

const APPROOT_PREFIX = "/v1.0/me/drive/special/approot";
const KIB320 = 327_680;
const ACCESS_TOKEN_SECONDS = 3599;
const REFRESH_TOKEN_MS = 90 * 24 * 3600 * 1000;
const GRANTED_SCOPE = "Files.ReadWrite.AppFolder User.Read";
const REGISTERED_REDIRECTS = [
  /^http:\/\/localhost(:\d+)?\/?$/,
  /^eu\.noteberg\.app:\/\/oauth\/microsoft$/,
];

const encoder = new TextEncoder();

export async function sha256b64url(text) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

async function bodyBytes(body) {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (typeof body === "string") return encoder.encode(body);
  if (ArrayBuffer.isView(body))
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (Object.prototype.toString.call(body) === "[object ArrayBuffer]") return new Uint8Array(body);
  return blobBytes(body);
}

function lowerHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
}

function respond(status, body, headers = {}) {
  const isBytes = ArrayBuffer.isView(body); // not instanceof: bytes may come from another realm
  const text = isBytes ? null : body === undefined ? "" : JSON.stringify(body);
  const h = lowerHeaders(headers);
  if (!isBytes && body !== undefined) h["content-type"] ??= "application/json";
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: STATUS_TEXT[status] ?? "",
    headers: { get: (name) => h[name.toLowerCase()] ?? null },
    text: async () => (isBytes ? new TextDecoder().decode(body) : text),
    json: async () => JSON.parse(text),
    blob: async () => new Blob([isBytes ? body : encoder.encode(text)]),
    arrayBuffer: async () => (isBytes ? body : encoder.encode(text)).buffer,
  };
}

const STATUS_TEXT = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  302: "Found",
  400: "Bad Request",
  401: "Unauthorized",
  404: "Not Found",
  409: "Conflict",
  412: "Precondition Failed",
  416: "Requested Range Not Satisfiable",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

function graphError(status, code, message, headers) {
  return respond(status, { error: { code, message } }, headers);
}

const guid = (n) => {
  const hex = n.toString(16).toUpperCase().padStart(12, "0");
  return `${hex.slice(-8).padStart(8, "0")}-0000-4000-8000-${hex}`;
};

export class MockGraphServer {
  constructor({ now = Date.now, clientId = "7660dd53-859a-4bbf-837b-e74f1ef2454b" } = {}) {
    this.now = now;
    this.clientId = clientId;
    this.nodes = new Map(); // lower-case path -> node; "" is the app folder
    this.requests = [];
    this._nextId = 1;
    this._pageSize = Number.POSITIVE_INFINITY;
    this._deltaSupported = true;
    this._deltaBreaksAfter = Number.POSITIVE_INFINITY; // pages answered before the feed fails
    this._deltaPages = 0;
    this._failNextQueue = [];
    this._failEveryRules = [];
    this._accessTokens = new Map(); // token -> expiresAt
    this._refreshTokens = new Map(); // token -> { expiresAt, used }
    this._codes = new Map(); // code -> { challenge, redirectUri, clientId }
    this._sessions = new Map(); // id -> upload session
    this._declineConsent = false;
    this._counter = 0;
    this.account = {
      id: "acct-1",
      displayName: "Test User",
      userPrincipalName: "test.user@example.com",
      mail: "test.user@example.com",
    };
  }

  // ─── test controls ─────────────────────────────────────────────────────────
  setPageSize(n) {
    this._pageSize = n;
  }
  /** The change feed answers this many pages and then fails (a feed that breaks off). */
  breakDeltaAfterPages(n) {
    this._deltaBreaksAfter = n;
    this._deltaPages = 0;
  }
  /** Whether the change feed (`/delta`) is offered; without it the service answers 400. */
  setDeltaSupported(on) {
    this._deltaSupported = on;
  }
  failNext({ method, pathMatch, status = 503, retryAfter, throws } = {}) {
    this._failNextQueue.push({ method, pathMatch, status, retryAfter, throws });
    return this;
  }
  failEvery({ method, pathMatch, status = 503, retryAfter, throws } = {}) {
    this._failEveryRules.push({ method, pathMatch, status, retryAfter, throws });
    return this;
  }
  clearFaults() {
    this._failNextQueue = [];
    this._failEveryRules = [];
  }
  declineNextConsent() {
    this._declineConsent = true;
  }
  /** Sign a user in without going through the browser: fresh tokens. */
  issueTokens() {
    const issued = this._issue();
    return { access_token: issued.access_token, refresh_token: issued.refresh_token };
  }
  /** Make every access token invalid at once (the server revoked them). */
  revokeAccessTokens() {
    this._accessTokens.clear();
  }

  // ─── OAuth: the browser part ───────────────────────────────────────────────
  /**
   * What the Microsoft sign-in page does once the user has approved (or not):
   * returns where the browser is sent next.
   * @returns {{redirectUrl?: string, error?: string}}
   */
  authorize(authorizeUrl) {
    const url = new URL(authorizeUrl);
    const p = url.searchParams;
    if (p.get("client_id") !== this.clientId)
      return { error: "AADSTS700016: Application not found" };
    if (p.get("response_type") !== "code") return { error: "unsupported response_type" };
    const redirectUri = p.get("redirect_uri");
    if (!REGISTERED_REDIRECTS.some((r) => r.test(redirectUri ?? ""))) {
      return { error: "AADSTS50011: The redirect URI does not match the registered ones" };
    }
    if (p.get("code_challenge_method") !== "S256" || !p.get("code_challenge")) {
      return { error: "AADSTS9002325: Proof Key for Code Exchange is required" };
    }
    const target = new URL(redirectUri);
    if (this._declineConsent) {
      this._declineConsent = false;
      target.searchParams.set("error", "access_denied");
      target.searchParams.set(
        "error_description",
        "The user has denied access to the scope requested by the client application.",
      );
    } else {
      const code = `code-${++this._counter}`;
      this._codes.set(code, {
        challenge: p.get("code_challenge"),
        redirectUri,
        clientId: p.get("client_id"),
      });
      target.searchParams.set("code", code);
    }
    if (p.get("state")) target.searchParams.set("state", p.get("state"));
    return { redirectUrl: target.toString() };
  }

  // ─── requests ──────────────────────────────────────────────────────────────
  async handle(url, init = {}) {
    const method = (init.method ?? "GET").toUpperCase();
    const headers = lowerHeaders(init.headers);
    const u = new URL(url);
    this.requests.push({
      method,
      url,
      host: u.host,
      path: decodeURIComponent(u.pathname),
      headers,
      body: init.body,
    });

    if (u.host === LOGIN_HOST) return this._token(method, headers, init.body);
    if (u.host === DOWNLOAD_HOST) return this._download(u);
    if (u.host === UPLOAD_HOST) return this._uploadChunk(u, method, headers, init.body);
    if (u.host !== GRAPH_HOST) return graphError(404, "itemNotFound", `Unknown host ${u.host}`);

    const fault = this._fault(method, u.pathname);
    if (fault) return fault;
    const denied = this._authorize(headers);
    if (denied) return denied;
    return this._graph(u, method, headers, init.body);
  }

  _fault(method, pathname) {
    const rule =
      this._failNextQueue.find((r) => this._ruleMatches(r, method, pathname)) ??
      this._failEveryRules.find((r) => this._ruleMatches(r, method, pathname));
    if (!rule) return null;
    const i = this._failNextQueue.indexOf(rule);
    if (i >= 0) this._failNextQueue.splice(i, 1);
    if (rule.throws) throw new Error(rule.throws === true ? "Network error" : rule.throws);
    const headers = rule.retryAfter != null ? { "Retry-After": String(rule.retryAfter) } : {};
    const code = rule.status === 429 ? "activityLimitReached" : "serviceNotAvailable";
    return graphError(rule.status, code, "Injected fault", headers);
  }

  _ruleMatches(rule, method, pathname) {
    if (rule.method && rule.method !== method) return false;
    if (rule.pathMatch && !decodeURIComponent(pathname).includes(rule.pathMatch)) return false;
    return true;
  }

  _authorize(headers) {
    const token = /^Bearer (.+)$/i.exec(headers.authorization ?? "")?.[1];
    const expiresAt = token ? this._accessTokens.get(token) : undefined;
    if (expiresAt === undefined || expiresAt <= this.now()) {
      return graphError(
        401,
        "InvalidAuthenticationToken",
        "Access token has expired or is not yet valid.",
      );
    }
    return null;
  }

  // ─── Microsoft identity ────────────────────────────────────────────────────
  _issue() {
    const n = ++this._counter;
    const access_token = `access-${n}`;
    const refresh_token = `refresh-${n}`;
    this._accessTokens.set(access_token, this.now() + ACCESS_TOKEN_SECONDS * 1000);
    this._refreshTokens.set(refresh_token, {
      expiresAt: this.now() + REFRESH_TOKEN_MS,
      used: false,
    });
    return {
      token_type: "Bearer",
      scope: GRANTED_SCOPE,
      expires_in: ACCESS_TOKEN_SECONDS,
      ext_expires_in: ACCESS_TOKEN_SECONDS,
      access_token,
      refresh_token,
    };
  }

  async _token(method, headers, body) {
    const bad = (error, description) => respond(400, { error, error_description: description });
    if (method !== "POST") return bad("invalid_request", "POST required");
    // Seen on Android: a token request that carries an Origin header is treated as a
    // cross-origin browser call and refused
    if (headers.origin) {
      return bad(
        "invalid_request",
        "AADSTS90023: Cross-origin token redemption is permitted only for the 'Single-Page Application' client-type or 'Native' client-type with origin registered in AllowedOriginForNativeAppCorsRequestInOAuthToken allow list.",
      );
    }
    const form = new URLSearchParams(typeof body === "string" ? body : String(body ?? ""));
    if (form.get("client_id") !== this.clientId)
      return bad("invalid_client", "AADSTS700016: Application not found");

    if (form.get("grant_type") === "authorization_code") {
      const entry = this._codes.get(form.get("code"));
      this._codes.delete(form.get("code"));
      if (!entry)
        return bad("invalid_grant", "AADSTS70000: The code is invalid or was already redeemed");
      if (entry.redirectUri !== form.get("redirect_uri")) {
        return bad(
          "invalid_grant",
          "AADSTS50011: The redirect URI does not match the one of the authorization request",
        );
      }
      const challenge = await sha256b64url(form.get("code_verifier") ?? "");
      if (challenge !== entry.challenge)
        return bad(
          "invalid_grant",
          "AADSTS501481: The code_verifier does not match the code_challenge",
        );
      return respond(200, this._issue());
    }

    if (form.get("grant_type") === "refresh_token") {
      const entry = this._refreshTokens.get(form.get("refresh_token"));
      if (!entry || entry.used || entry.expiresAt <= this.now()) {
        return bad(
          "invalid_grant",
          "AADSTS70000: The refresh token is invalid, expired or was already used",
        );
      }
      entry.used = true; // rotation: the old one is spent (stricter than Microsoft, to catch lost tokens)
      return respond(200, this._issue());
    }
    return bad("unsupported_grant_type", "grant_type not supported");
  }

  // ─── Graph: tree ───────────────────────────────────────────────────────────
  _key(path) {
    return path.toLowerCase();
  }
  _ensureRoot() {
    if (!this.nodes.has("")) {
      this.nodes.set("", this._node("NoteBerg", true, ""));
    }
  }
  _node(name, isFolder, parentKey) {
    const id = guid(this._nextId++);
    return {
      id,
      name,
      isFolder,
      parentKey,
      bytes: new Uint8Array(0),
      version: 1,
      mtime: this.now(),
      ctime: this.now(),
    };
  }
  _parentKey(path) {
    const i = path.lastIndexOf("/");
    return i < 0 ? "" : this._key(path.slice(0, i));
  }
  _ensureFolders(path) {
    const parts = path.split("/").filter(Boolean);
    this._ensureRoot();
    for (let i = 1; i < parts.length; i++) {
      const sub = parts.slice(0, i).join("/");
      if (!this.nodes.has(this._key(sub))) {
        this.nodes.set(this._key(sub), this._node(parts[i - 1], true, this._parentKey(sub)));
      }
    }
  }
  _children(key) {
    return [...this.nodes.entries()]
      .filter(([k, n]) => k !== "" && n.parentKey === key)
      .map(([, n]) => n);
  }
  _pathOf(node) {
    for (const [k, n] of this.nodes) if (n === node) return k;
    return "";
  }
  _remove(key) {
    for (const k of [...this.nodes.keys()]) {
      if (k === key || k.startsWith(`${key}/`)) this.nodes.delete(k);
    }
  }
  _iso(ms) {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  _item(key, node) {
    const parentPath = node.parentKey === "" ? "" : `/${this._displayPath(node.parentKey)}`;
    const item = {
      id: node.id,
      name: node.name,
      size: node.isFolder ? this._children(key).length : node.bytes.length,
      eTag: `"{${node.id}},${node.version}"`,
      cTag: `"c:{${node.id}},${node.version}"`,
      createdDateTime: this._iso(node.ctime),
      lastModifiedDateTime: this._iso(node.mtime),
      parentReference: {
        driveId: "drive-1",
        id:
          node.parentKey === "" && key === ""
            ? "root-id"
            : (this.nodes.get(node.parentKey)?.id ?? "approot-id"),
        path: key === "" ? "/drive/root:/Apps" : `/drive/root:/Apps/NoteBerg${parentPath}`,
      },
    };
    item["@odata.etag"] = item.eTag;
    if (node.isFolder) item.folder = { childCount: this._children(key).length };
    else {
      item.file = { mimeType: "application/octet-stream" };
      item["@microsoft.graph.downloadUrl"] = `https://${DOWNLOAD_HOST}/${node.id}/${node.version}`;
    }
    return item;
  }
  _displayPath(key) {
    const parts = [];
    let k = key;
    while (k !== "") {
      const n = this.nodes.get(k);
      parts.unshift(n?.name ?? k);
      k = n?.parentKey ?? "";
    }
    return parts.join("/");
  }

  async _graph(u, method, headers, body) {
    const path = decodeURIComponent(u.pathname);
    if (path === "/v1.0/me") return respond(200, this.account);

    // Addressed by item id (what a folder is created through, see below)
    let byId = false;
    let itemPath = "";
    let suffix = "";
    const idMatch = /^\/v1\.0\/me\/drive\/items\/([^/]+)(\/.*)?$/.exec(path);
    if (idMatch) {
      const found = [...this.nodes.entries()].find(([, n]) => n.id === idMatch[1]);
      if (!found) return graphError(404, "itemNotFound", "The resource could not be found.");
      byId = true;
      itemPath = found[0] === "" ? "" : this._displayPath(found[0]);
      suffix = idMatch[2] ?? "";
    } else if (!path.startsWith(APPROOT_PREFIX)) {
      return graphError(404, "itemNotFound", "Resource not found");
    }

    const rest = byId ? "" : u.pathname.slice(APPROOT_PREFIX.length);
    if (byId) {
      // already resolved
    } else if (rest.startsWith(":/")) {
      const m = /^:\/([^:]*)(?::(\/.*)?)?$/.exec(rest);
      if (!m) return graphError(400, "invalidRequest", "Malformed path");
      itemPath = m[1].split("/").filter(Boolean).map(decodeURIComponent).join("/");
      suffix = m[2] ?? "";
    } else {
      suffix = rest;
    }
    const key = this._key(itemPath);
    const query = u.searchParams;
    const q = (name) => query.get(name);

    // The app folder exists as soon as it is asked for
    if (itemPath === "") this._ensureRoot();

    if (suffix === "/createUploadSession" && method === "POST") {
      const spec = body
        ? JSON.parse(typeof body === "string" ? body : await new Response(body).text())
        : {};
      const conflictBehavior = spec?.item?.["@microsoft.graph.conflictBehavior"] ?? "replace";
      const ifMatch = headers["if-match"] ?? null;
      const existing = this.nodes.get(key);
      if (existing?.isFolder) {
        return graphError(409, "nameAlreadyExists", "A folder with that name exists.");
      }
      if (ifMatch && (!existing || ifMatch !== `"{${existing.id}},${existing.version}"`)) {
        return graphError(
          412,
          "preconditionFailed",
          "The request ETag does not match the current version.",
        );
      }
      if (existing && conflictBehavior === "fail") {
        return graphError(409, "nameAlreadyExists", "The specified name already exists.");
      }
      const id = `s${++this._counter}`;
      this._sessions.set(id, {
        path: itemPath,
        received: 0,
        parts: [],
        conflictBehavior,
        ifMatch,
      });
      return respond(200, {
        uploadUrl: `https://${UPLOAD_HOST}/session/${id}`,
        expirationDateTime: this._iso(this.now() + 3600_000),
      });
    }

    // The change feed, read from the start: every item below the app folder, the folder
    // itself first, in no useful order (measured on the real service, 2026-11-24: the
    // app folder first, then its items, files and folders mixed, 200 per page, the last
    // page ends with a deltaLink; every item carries its parent's id)
    if (suffix === "/delta" && itemPath === "" && method === "GET") {
      if (!this._deltaSupported || byId)
        return graphError(400, "invalidRequest", "Invalid request");
      if (++this._deltaPages > this._deltaBreaksAfter)
        return graphError(400, "invalidRequest", "Invalid request");
      const all = [...this.nodes.entries()].map(([k, n]) => this._item(k, n));
      const size = Math.min(this._pageSize, Number(q("$top")) || 200, 200);
      const offset = Number(q("$skiptoken")) || 0;
      const result = { value: all.slice(offset, offset + size) };
      if (offset + size < all.length) {
        const next = new URL(u.toString());
        next.searchParams.set("$skiptoken", String(offset + size));
        result["@odata.nextLink"] = next.toString();
      } else {
        result["@odata.deltaLink"] = `${u.origin}${u.pathname}?token=end`;
      }
      return respond(200, result);
    }

    if (suffix === "/children" && method === "GET") {
      const node = this.nodes.get(key);
      if (!node?.isFolder)
        return graphError(404, "itemNotFound", "The resource could not be found.");
      const all = this._children(key);
      const top = Number(q("$top")) || Number.POSITIVE_INFINITY;
      const size = Math.min(this._pageSize, top, 200);
      const offset = Number(q("$skiptoken")) || 0;
      const page = all.slice(offset, offset + size);
      const result = {
        value: page.map((n) => this._item(this._key(this._childPath(itemPath, n)), n)),
      };
      if (offset + size < all.length) {
        const next = new URL(u.toString());
        next.searchParams.set("$skiptoken", String(offset + size));
        result["@odata.nextLink"] = next.toString();
      }
      return respond(200, result);
    }

    if (suffix === "/children" && method === "POST") {
      // Measured on the real service (2026-11-24, personal account): creating a folder through
      // the special/approot address or an approot:/path: address is refused with
      // 400 invalidRequest "Invalid request", whatever the body; only the item id works.
      if (!byId) return graphError(400, "invalidRequest", "Invalid request");
      const node = this.nodes.get(key);
      if (!node?.isFolder)
        return graphError(404, "itemNotFound", "The parent folder could not be found.");
      const spec = JSON.parse(typeof body === "string" ? body : await new Response(body).text());
      const childPath = this._childPath(itemPath, { name: spec.name });
      const existing = this.nodes.get(this._key(childPath));
      const behavior = spec["@microsoft.graph.conflictBehavior"] ?? "fail";
      if (existing && behavior === "fail")
        return graphError(409, "nameAlreadyExists", "The specified name already exists.");
      if (!existing) this.nodes.set(this._key(childPath), this._node(spec.name, true, key));
      const created = this.nodes.get(this._key(childPath));
      return respond(201, this._item(this._key(childPath), created));
    }

    if (suffix === "/content" && method === "GET") {
      const node = this.nodes.get(key);
      if (!node || node.isFolder)
        return graphError(404, "itemNotFound", "The resource could not be found.");
      return respond(302, undefined, {
        Location: `https://${DOWNLOAD_HOST}/${node.id}/${node.version}`,
      });
    }

    if (suffix === "/content" && method === "PUT") {
      return this._putContent(
        itemPath,
        key,
        headers,
        q("@microsoft.graph.conflictBehavior"),
        await bodyBytes(body),
      );
    }

    if (suffix === "" && method === "GET") {
      const node = this.nodes.get(key);
      if (!node) return graphError(404, "itemNotFound", "The resource could not be found.");
      return respond(200, this._item(key, node));
    }

    if (suffix === "" && method === "DELETE") {
      if (!this.nodes.has(key) || key === "")
        return graphError(404, "itemNotFound", "The resource could not be found.");
      this._remove(key);
      return respond(204);
    }

    return graphError(400, "invalidRequest", `Unsupported request ${method} ${suffix}`);
  }

  _childPath(parentPath, node) {
    return parentPath === "" ? node.name : `${parentPath}/${node.name}`;
  }

  _putContent(itemPath, key, headers, conflictBehavior, bytes) {
    const existing = this.nodes.get(key);
    if (existing?.isFolder)
      return graphError(409, "nameAlreadyExists", "A folder with that name exists.");
    const ifMatch = headers["if-match"];
    if (existing) {
      if (ifMatch && ifMatch !== `"{${existing.id}},${existing.version}"`) {
        return graphError(
          412,
          "preconditionFailed",
          "The request ETag does not match the current version.",
        );
      }
      if (conflictBehavior === "fail")
        return graphError(409, "nameAlreadyExists", "The specified name already exists.");
      existing.bytes = bytes;
      existing.version += 1;
      existing.mtime = this.now();
      return respond(200, this._item(key, existing));
    }
    if (ifMatch)
      return graphError(
        412,
        "preconditionFailed",
        "The request ETag does not match the current version.",
      );
    this._ensureFolders(itemPath);
    const name = itemPath.split("/").pop();
    const node = this._node(name, false, this._parentKey(itemPath));
    node.bytes = bytes;
    this.nodes.set(key, node);
    return respond(201, this._item(key, node));
  }

  // ─── downloads and upload sessions ─────────────────────────────────────────
  _download(u) {
    const [, id] = u.pathname.split("/");
    const node = [...this.nodes.values()].find((n) => n.id === id && !n.isFolder);
    if (!node) return respond(404, { error: { code: "itemNotFound", message: "Gone" } });
    return respond(200, node.bytes, { "Content-Length": String(node.bytes.length) });
  }

  async _uploadChunk(u, method, headers, body) {
    const id = u.pathname.split("/").pop();
    if (method === "DELETE") {
      this._sessions.delete(id);
      return respond(204);
    }
    const session = this._sessions.get(id);
    if (!session) return graphError(404, "itemNotFound", "The upload session was not found.");
    if (method !== "PUT") return graphError(400, "invalidRequest", "PUT required");
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers["content-range"] ?? "");
    if (!m) return graphError(400, "invalidRequest", "Content-Range is required");
    const [start, end, total] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const chunk = await bodyBytes(body);
    if (start !== session.received) {
      return graphError(416, "invalidRange", `The range does not start at ${session.received}.`);
    }
    if (chunk.length !== end - start + 1)
      return graphError(400, "invalidRequest", "Content-Length does not match Content-Range");
    const isLast = end + 1 === total;
    if (!isLast && chunk.length % KIB320 !== 0) {
      return graphError(
        400,
        "invalidRequest",
        "A chunk must be a multiple of 320 KiB, except the last.",
      );
    }
    session.parts.push(chunk);
    session.received += chunk.length;
    if (!isLast) {
      return respond(202, {
        expirationDateTime: this._iso(this.now() + 3600_000),
        nextExpectedRanges: [`${session.received}-`],
      });
    }
    this._sessions.delete(id);
    const all = new Uint8Array(session.received);
    let offset = 0;
    for (const part of session.parts) {
      all.set(part, offset);
      offset += part.length;
    }
    const key = this._key(session.path);
    return this._putContent(
      session.path,
      key,
      session.ifMatch ? { "if-match": session.ifMatch } : {},
      session.conflictBehavior === "fail" ? "fail" : undefined,
      all,
    );
  }

  // ─── what a sync story needs to look at (same names as the WebDAV mock) ─────
  /** engine path ("/NoteBerg/notebooks/...") -> app-folder-relative path */
  _rel(enginePath) {
    return enginePath.replace(/^\/NoteBerg\/?/, "");
  }
  get files() {
    return {
      get: (enginePath) => {
        const node = this.nodes.get(this._key(this._rel(enginePath)));
        if (!node || node.isFolder) return undefined;
        return {
          isCollection: false,
          content: new TextDecoder().decode(node.bytes),
          etag: `{${node.id}},${node.version}`,
        };
      },
      delete: (enginePath) => this._remove(this._key(this._rel(enginePath))),
    };
  }
  /** The exact bytes of a file, or null. */
  bytesOf(enginePath) {
    const node = this.nodes.get(this._key(this._rel(enginePath)));
    return node && !node.isFolder ? node.bytes : null;
  }
  /** Does a file or folder exist? (The app folder itself exists once something asked for it.) */
  has(enginePath) {
    return this.nodes.has(this._key(this._rel(enginePath)));
  }
  seed(enginePath, content) {
    const rel = this._rel(enginePath);
    this._ensureRoot();
    this._ensureFolders(rel);
    const key = this._key(rel);
    const bytes = typeof content === "string" ? encoder.encode(content) : content;
    const existing = this.nodes.get(key);
    if (existing) {
      existing.bytes = bytes;
      existing.version += 1;
      return;
    }
    const node = this._node(rel.split("/").pop(), false, this._parentKey(rel));
    node.bytes = bytes;
    this.nodes.set(key, node);
  }
  seedFolder(enginePath) {
    const rel = this._rel(enginePath);
    this._ensureRoot();
    if (rel === "") return;
    this._ensureFolders(`${rel}/x`);
    if (!this.nodes.has(this._key(rel))) {
      this.nodes.set(this._key(rel), this._node(rel.split("/").pop(), true, this._parentKey(rel)));
    }
  }
  seedNotebook(id, { title = "Notebook", modified = Date.now(), ...rest } = {}) {
    this.seed(
      `/NoteBerg/notebooks/${id}/_notebook.json`,
      JSON.stringify({ id, title, modified, ...rest }),
    );
    this.seedFolder(`/NoteBerg/notebooks/${id}/notes`);
    return this;
  }
  seedNote(notebookId, note) {
    const dir = notebookId ? `/NoteBerg/notebooks/${notebookId}/notes` : "/NoteBerg/quickNotes";
    this.seedFolder(dir);
    this.seed(`${dir}/${note.id}.json`, JSON.stringify(note));
    return this;
  }
  seedTombstone(notebookId, tombstone) {
    const path = notebookId
      ? `/NoteBerg/notebooks/${notebookId}/_tombstones.json`
      : "/NoteBerg/notebooks/_tombstones.json";
    this.seed(path, JSON.stringify(tombstone));
    return this;
  }
}

/**
 * Route a mocked `fetch` (the Tauri HTTP plugin) to the server.
 *
 * The plugin's own behaviour is modelled here, not in the server: it adds the
 * webview's Origin to every request unless the caller passes an empty Origin
 * (with its `unsafe-headers` feature), which removes it. The server sees what
 * would be on the wire.
 */
export function wireGraphServer(
  fetchMock,
  server,
  { webviewOrigin = "http://tauri.localhost" } = {},
) {
  fetchMock.mockImplementation((url, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    const originKey = Object.keys(headers).find((k) => k.toLowerCase() === "origin");
    if (originKey === undefined) headers.Origin = webviewOrigin;
    else if (headers[originKey] === "") delete headers[originKey];
    return server.handle(url, { ...init, headers });
  });
  return fetchMock;
}
