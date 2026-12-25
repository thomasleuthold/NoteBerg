/**
 * src/modules/__fixtures__/mockDriveServer.js
 * A stateful mock of Google Drive v3 (the hidden `appDataFolder`, scope
 * `drive.appdata`) and of Google's OAuth endpoints, for the Google Drive
 * provider tests.
 *
 * Drive it with `wireDriveServer(fetchMock, server)` after
 * `vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }))`.
 *
 * HOW MUCH OF THIS IS KNOWN. Nothing here has been recorded from the real service
 * yet (the OneDrive mock was checked against a live run; this one has not been).
 * Everything is DOCUMENTED by Google (Drive API v3 reference, the OAuth 2.0 guides
 * for installed and Android apps). What the author is NOT sure of is marked
 * ASSUMED in the code and in mockDriveServer.test.js; the live contract run
 * (googleDrive provider, opt-in) is where each ASSUMED line gets confirmed or
 * corrected. Until then those lines are strict on purpose: where the real
 * service might be either way, the mock takes the way that is harder for the
 * provider, so a provider that passes is safe in both cases.
 *
 * What the mock reproduces, because the provider has to survive it:
 *  - Files are addressed by ID. Names are NOT unique: two files with the same
 *    name in one folder are normal (two devices creating the same folder at once).
 *  - There is no etag and no conditional write. A file has `md5Checksum` (content)
 *    and `version` (every change, also a rename; not consecutive). `If-Match` is
 *    ignored. Rewriting identical bytes keeps the md5 and raises the version.
 *  - `files.list` is eventually consistent (`setIndexLag`): a new file may be
 *    missing for a while, a deleted one may still show, a changed one shows its
 *    old metadata. `files.get` by ID is always current.
 *  - The `fields` parameter decides what comes back. By default a file has only
 *    kind, id, name, mimeType. Asking for a field that does not exist is a 400.
 *  - Paging with opaque tokens; the default order is unrelated to creation.
 *  - Query strings (`q`) with Drive's escaping (`\'`), names compared
 *    case-insensitively in a query (ASSUMED), so the provider must check the name.
 *  - multipart/related uploads, resumable uploads (308 + Range, 256 KiB chunks,
 *    status query, a session URI that needs no token), `generateIds` and creating
 *    with a chosen ID (a retry of a create that lost its answer is then safe).
 *  - Errors in Google's shape; rate limits are 403 (`rateLimitExceeded`,
 *    `userRateLimitExceeded`) or 429, quota is 403 `storageQuotaExceeded`,
 *    server trouble is 5xx `backendError`.
 *  - OAuth: a Desktop client (loopback redirect, needs the client secret) and an
 *    Android client (reverse-client-ID scheme, no secret); refresh tokens do NOT
 *    rotate; a refresh token is only issued with `access_type=offline` plus
 *    consent (or on the very first grant); in Testing status refresh tokens
 *    die after 7 days; the user may leave a scope unticked (granular consent).
 *
 * Paths in the inspection API are the engine's: "/NoteBerg/notebooks/x/...",
 * which are relative to the app data folder.
 */

import { createHash } from "node:crypto";
import { base64url, blobBytes } from "../sync_providers/utils.js";

const API_HOST = "www.googleapis.com";
const TOKEN_HOST = "oauth2.googleapis.com";
const OPENID_HOST = "openidconnect.googleapis.com";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const SCOPE_APPDATA = "https://www.googleapis.com/auth/drive.appdata";
const SCOPE_EMAIL = "https://www.googleapis.com/auth/userinfo.email";
const SCOPE_PROFILE = "https://www.googleapis.com/auth/userinfo.profile";
const SCOPE_ALIASES = { email: SCOPE_EMAIL, profile: SCOPE_PROFILE };
// In the order Google lists a granted scope string (the order itself is not promised)
const KNOWN_SCOPES = ["openid", SCOPE_EMAIL, SCOPE_PROFILE, SCOPE_APPDATA];

const KIB256 = 262_144; // a resumable chunk is a multiple of this, except the last
const ACCESS_TOKEN_SECONDS = 3599;
const TESTING_REFRESH_MS = 7 * 24 * 3600 * 1000;
const SESSION_MS = 7 * 24 * 3600 * 1000;
const CODE_MS = 10 * 60 * 1000;
const MAX_REFRESH_TOKENS_PER_CLIENT = 100; // beyond that the oldest stops working
const MAX_PAGE_SIZE = 1000;
const DEFAULT_PAGE_SIZE = 100;

export const DEFAULT_CLIENTS = Object.freeze({
  desktop: Object.freeze({
    id: "322315681991-dgntpvpe16ka2d2fu163ctb6ru8ek3kp.apps.googleusercontent.com",
    type: "desktop",
    secret: "GOCSPX-mock-desktop-secret",
    // Loopback with any port (127.0.0.1, localhost, [::1])
    redirects: [/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(\/.*)?$/],
  }),
  android: Object.freeze({
    id: "322315681991-c66l5jmofqcaciabebinm0t3d2h73o0b.apps.googleusercontent.com",
    type: "android",
    secret: null,
    // ASSUMED: the reverse client ID is the only scheme an Android client takes
    redirects: [
      /^com\.googleusercontent\.apps\.322315681991-c66l5jmofqcaciabebinm0t3d2h73o0b:\/oauth2redirect(\?.*)?$/,
    ],
  }),
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ─── small helpers ───────────────────────────────────────────────────────────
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

const STATUS_TEXT = {
  200: "OK",
  201: "Created",
  204: "No Content",
  206: "Partial Content",
  308: "Resume Incomplete",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  416: "Requested Range Not Satisfiable",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

const GOOGLE_STATUS = {
  400: "INVALID_ARGUMENT",
  401: "UNAUTHENTICATED",
  403: "PERMISSION_DENIED",
  404: "NOT_FOUND",
  409: "ALREADY_EXISTS",
  429: "RESOURCE_EXHAUSTED",
  500: "INTERNAL",
  503: "UNAVAILABLE",
};

function respond(status, body, headers = {}) {
  const isBytes = ArrayBuffer.isView(body); // not instanceof: bytes may come from another realm
  const h = lowerHeaders(headers);
  // Google answers some refusals as plain text (the resumable upload ones)
  const plain = typeof body === "string" && /^text\//.test(h["content-type"] ?? "");
  const text = isBytes ? null : body === undefined ? "" : plain ? body : JSON.stringify(body);
  if (!isBytes && body !== undefined) h["content-type"] ??= "application/json; charset=UTF-8";
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: STATUS_TEXT[status] ?? "",
    headers: { get: (name) => h[name.toLowerCase()] ?? null },
    text: async () => (isBytes ? decoder.decode(body) : text),
    json: async () => JSON.parse(text),
    blob: async () => new Blob([isBytes ? body : encoder.encode(text)]),
    arrayBuffer: async () => {
      const bytes = isBytes ? body : encoder.encode(text);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  };
}

/** A Drive API error, in the shape the v3 API answers with. */
function driveError(status, reason, message, { location, locationType, headers } = {}) {
  return respond(
    status,
    {
      error: {
        code: status,
        message,
        errors: [
          {
            message,
            domain: "global",
            reason,
            ...(location ? { location, locationType } : {}),
          },
        ],
        ...(GOOGLE_STATUS[status] ? { status: GOOGLE_STATUS[status] } : {}),
      },
    },
    headers,
  );
}

const notFound = (id) =>
  driveError(404, "notFound", `File not found: ${id}.`, {
    location: "fileId",
    locationType: "parameter",
  });

/** A response the code below wants to return from deep inside a helper. */
class Reply extends Error {
  constructor(response) {
    super("reply");
    this.response = response;
  }
}
const fail = (...args) => new Reply(driveError(...args));

const md5Of = (bytes) => createHash("md5").update(bytes).digest("hex");
const sha1Of = (bytes) => createHash("sha1").update(bytes).digest("hex");
const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function sha256b64url(text) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

function findBytes(haystack, needle, from = 0) {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** multipart/related: first part the JSON metadata, second part the content. */
function parseMultipart(bytes, contentType) {
  const boundary = /boundary="?([^";]+)"?/i.exec(contentType ?? "")?.[1];
  if (!boundary) return null;
  const delimiter = encoder.encode(`--${boundary}`);
  const parts = [];
  let at = findBytes(bytes, delimiter);
  while (at >= 0) {
    const start = at + delimiter.length;
    if (bytes[start] === 0x2d && bytes[start + 1] === 0x2d) break; // the closing "--"
    const next = findBytes(bytes, delimiter, start);
    if (next < 0) return null;
    // part = CRLF headers CRLF CRLF body CRLF
    let part = bytes.subarray(start, next);
    if (part[0] === 0x0d && part[1] === 0x0a) part = part.subarray(2);
    const split = findBytes(part, encoder.encode("\r\n\r\n"));
    if (split < 0) return null;
    const headerText = decoder.decode(part.subarray(0, split));
    let content = part.subarray(split + 4);
    if (content.length >= 2 && content[content.length - 2] === 0x0d) {
      content = content.subarray(0, content.length - 2);
    }
    parts.push({ headers: headerText, content });
    at = next;
  }
  if (parts.length !== 2) return null;
  return {
    metadata: JSON.parse(decoder.decode(parts[0].content) || "{}"),
    media: new Uint8Array(parts[1].content),
    mediaType: /content-type:\s*([^\r\n]+)/i.exec(parts[1].headers)?.[1]?.trim() ?? null,
  };
}

// ─── the `fields` parameter ──────────────────────────────────────────────────
const FILE_FIELDS = [
  "kind",
  "id",
  "name",
  "mimeType",
  "parents",
  "spaces",
  "md5Checksum",
  "sha1Checksum",
  "sha256Checksum",
  "size",
  "quotaBytesUsed",
  "createdTime",
  "modifiedTime",
  "version",
  "trashed",
  "explicitlyTrashed",
  "ownedByMe",
  "originalFilename",
  "fileExtension",
  "headRevisionId",
];
const DEFAULT_FILE_FIELDS = "kind,id,name,mimeType";
const DEFAULT_LIST_FIELDS = "kind,nextPageToken,incompleteSearch,files(kind,id,name,mimeType)";

function parseMask(text) {
  let i = 0;
  function list() {
    const out = {};
    while (i < text.length) {
      let name = "";
      while (i < text.length && !",()".includes(text[i])) name += text[i++];
      name = name.trim();
      if (text[i] === "(") {
        i++;
        out[name] = list();
      } else if (name) out[name] = true;
      if (text[i] === ",") i++;
      else if (text[i] === ")") {
        i++;
        return out;
      }
    }
    return out;
  }
  return list();
}

function badField(name) {
  return fail(400, "invalidParameter", `Invalid field selection ${name}`, {
    location: "fields",
    locationType: "parameter",
  });
}

function projectFile(file, tree) {
  if (tree["*"]) return { ...file };
  const out = {};
  for (const key of Object.keys(tree)) {
    if (!FILE_FIELDS.includes(key)) throw badField(key);
    if (file[key] !== undefined) out[key] = file[key];
  }
  return out;
}

// ─── Drive search queries ────────────────────────────────────────────────────
const invalidQuery = () =>
  fail(400, "invalid", "Invalid Value", { location: "q", locationType: "parameter" });

/** Split on top-level "and", honouring 'quoted \' strings'. Anything fancier is refused. */
function splitClauses(q) {
  const clauses = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < q.length; i++) {
    const c = q[i];
    if (quoted) {
      current += c;
      if (c === "\\") current += q[++i] ?? "";
      else if (c === "'") quoted = false;
    } else if (c === "'") {
      quoted = true;
      current += c;
    } else if (/^\s+and\s+/i.test(q.slice(i))) {
      clauses.push(current.trim());
      current = "";
      i += /^\s+and\s+/i.exec(q.slice(i))[0].length - 1;
    } else current += c;
  }
  if (quoted) throw invalidQuery();
  clauses.push(current.trim());
  return clauses;
}

/** 'it\'s' -> it's. A lone or unknown escape is an invalid query, as on Drive. */
function unquote(text) {
  const m = /^'((?:[^'\\]|\\.)*)'$/.exec(text);
  if (!m) throw invalidQuery();
  let out = "";
  for (let i = 0; i < m[1].length; i++) {
    const c = m[1][i];
    if (c === "\\") {
      const next = m[1][++i];
      if (next !== "'" && next !== "\\") throw invalidQuery();
      out += next;
    } else out += c;
  }
  return out;
}

function compileQuery(q, resolveAlias) {
  if (!q?.trim()) return () => true;
  const tests = splitClauses(q).map((clause) => {
    let m = /^('(?:[^'\\]|\\.)*')\s+in\s+parents$/i.exec(clause);
    if (m) {
      const parent = resolveAlias(unquote(m[1]));
      return (st) => st.parents?.includes(parent) ?? false;
    }
    m = /^name\s+(=|!=|contains)\s+('(?:[^'\\]|\\.)*')$/i.exec(clause);
    if (m) {
      const value = unquote(m[2]).toLowerCase();
      if (m[1] === "=") return (st) => st.name.toLowerCase() === value; // ASSUMED: case-insensitive
      if (m[1] === "!=") return (st) => st.name.toLowerCase() !== value;
      return (st) => st.name.toLowerCase().includes(value);
    }
    m = /^mimeType\s+(=|!=)\s+('(?:[^'\\]|\\.)*')$/i.exec(clause);
    if (m) {
      const value = unquote(m[2]);
      return m[1] === "=" ? (st) => st.mimeType === value : (st) => st.mimeType !== value;
    }
    m = /^trashed\s*=\s*(true|false)$/i.exec(clause);
    if (m) return (st) => st.trashed === (m[1].toLowerCase() === "true");
    m = /^(modifiedTime|createdTime)\s*(>=|<=|>|<|=)\s*('(?:[^'\\]|\\.)*')$/.exec(clause);
    if (m) {
      const at = Date.parse(unquote(m[3]));
      if (Number.isNaN(at)) throw invalidQuery();
      return (st) => {
        const have = Date.parse(st[m[1]]);
        return {
          ">": have > at,
          "<": have < at,
          ">=": have >= at,
          "<=": have <= at,
          "=": have === at,
        }[m[2]];
      };
    }
    throw invalidQuery();
  });
  return (st) => tests.every((t) => t(st));
}

// ─── the server ──────────────────────────────────────────────────────────────
export class MockDriveServer {
  /**
   * @param {object} [options]
   * @param {() => number} [options.now]
   * @param {"testing"|"production"} [options.publishing]  the consent screen's status
   * @param {object} [options.clients]  replaces DEFAULT_CLIENTS
   * @param {object} [options.account]
   * @param {number} [options.quotaBytes]  Drive storage the user has in total
   */
  constructor({
    now = Date.now,
    publishing = "testing",
    clients = DEFAULT_CLIENTS,
    account = {},
    quotaBytes = 15 * 1024 ** 3,
  } = {}) {
    this.now = now;
    this.publishing = publishing;
    this.clients = clients;
    this.account = {
      sub: "108765432109876543210",
      email: "test.user@gmail.com",
      name: "Test User",
      given_name: "Test",
      picture: "https://lh3.googleusercontent.example/a/test",
      ...account,
    };
    this.testUsers = new Set([this.account.email]);
    this.quotaBytes = quotaBytes;
    this.requests = [];

    this.nodes = new Map(); // id -> node (deleted nodes stay, flagged `gone`)
    this._idCounter = 0;
    this._seq = 0;
    this._version = 1_000;
    this._reservedIds = new Set();
    this._lagMs = 0;
    this._pageSize = Number.POSITIVE_INFINITY;
    this._failNextQueue = [];
    this._failEveryRules = [];
    this._rateLimit = null;
    this._recent = [];
    this._sessions = new Map();
    this._cascadeMs = 2000;
    this._cascading = false;

    this._counter = 0;
    this._accessTokens = new Map(); // token -> { expiresAt, scopes, grantId, clientId }
    this._refreshTokens = new Map(); // token -> { grantId, clientId, expiresAt, valid }
    this._refreshByClient = new Map(); // clientId -> [token] oldest first
    this._grants = new Map(); // grantId -> { scopes: Set, revoked }
    this._grantedClients = new Set();
    this._codes = new Map();
    this._declineConsent = false;
    this._grantOnly = null;

    this.rootId = this._newId();
    this.nodes.set(this.rootId, {
      id: this.rootId,
      name: "App Data",
      mimeType: FOLDER_MIME,
      parents: undefined,
      bytes: new Uint8Array(0),
      md5: null,
      version: this._nextVersion(),
      createdTime: this.now(),
      modifiedTime: this.now(),
      trashed: false,
      gone: null,
      history: [],
      seq: 0,
      isRoot: true,
    });
  }

  // ─── test controls ─────────────────────────────────────────────────────────
  setPageSize(n) {
    this._pageSize = n;
  }
  /** How long `files.list` takes to show a write, a rename or a delete (ms of the injected clock). */
  setIndexLag(ms) {
    this._lagMs = ms;
  }
  /** How long a deleted folder's contents live on before they are deleted too (ms of the injected clock). */
  setCascadeDelay(ms) {
    this._cascadeMs = ms;
  }
  /** Free space of the user's Drive, in bytes, for new content. */
  setQuota(bytes) {
    this.quotaBytes = bytes;
  }
  /** More than `perSecond` API requests within one second get 403 userRateLimitExceeded. */
  setRateLimit({ perSecond, status = 403, reason = "userRateLimitExceeded" } = {}) {
    this._rateLimit = perSecond == null ? null : { perSecond, status, reason };
  }
  failNext({ method, pathMatch, status = 503, reason, message, retryAfter, throws } = {}) {
    this._failNextQueue.push({ method, pathMatch, status, reason, message, retryAfter, throws });
    return this;
  }
  /**
   * The next matching request is carried out and then the connection breaks: the caller gets a
   * network error and never learns that the write happened.
   */
  loseNextAnswer({ method, pathMatch } = {}) {
    this._failNextQueue.push({ method, pathMatch, lostAnswer: true });
    return this;
  }
  failEvery({ method, pathMatch, status = 503, reason, message, retryAfter, throws } = {}) {
    this._failEveryRules.push({ method, pathMatch, status, reason, message, retryAfter, throws });
    return this;
  }
  clearFaults() {
    this._failNextQueue = [];
    this._failEveryRules = [];
    this._rateLimit = null;
  }
  declineNextConsent() {
    this._declineConsent = true;
  }
  /** The user leaves every scope but these unticked on the consent screen (granular consent). */
  grantOnly(scopes) {
    this._grantOnly = scopes ? new Set(scopes.map((s) => SCOPE_ALIASES[s] ?? s)) : null;
  }
  /** Sign a user in without the browser. */
  issueTokens({
    clientId = this.clients.desktop.id,
    scopes = [SCOPE_APPDATA, "openid", "email"],
  } = {}) {
    const grant = this._newGrant(this._normaliseScopes(scopes));
    const issued = this._issue({ clientId, grant, refresh: true });
    return {
      access_token: issued.access_token,
      refresh_token: issued.refresh_token,
      scope: issued.scope,
    };
  }
  /** Every access token stops working at once (revoked, or just expired). */
  revokeAccessTokens() {
    this._accessTokens.clear();
  }
  /** The user withdrew the app's access in their Google account: refreshing fails with invalid_grant. */
  revokeGrants() {
    for (const grant of this._grants.values()) grant.revoked = true;
    this._accessTokens.clear();
  }

  // ─── OAuth: the browser part ───────────────────────────────────────────────
  /**
   * What Google's sign-in page does once the user has decided: where the browser goes next.
   * @param {string} authorizeUrl
   * @param {{as?: string}} [options]  the Google account that signs in (default: the test account)
   * @returns {{redirectUrl?: string, error?: string}}  `error`: Google shows an error page, nothing is redirected
   */
  authorize(authorizeUrl, { as = this.account.email } = {}) {
    const url = new URL(authorizeUrl);
    const p = url.searchParams;
    const client = Object.values(this.clients).find((c) => c.id === p.get("client_id"));
    if (!client) return { error: "Error 401: invalid_client. The OAuth client was not found." };
    const redirectUri = p.get("redirect_uri") ?? "";
    if (!client.redirects.some((r) => r.test(redirectUri))) {
      return { error: "Error 400: redirect_uri_mismatch" };
    }
    if (p.get("response_type") !== "code") {
      return { error: "Error 400: invalid_request. Missing or unsupported response_type." };
    }
    if (p.get("code_challenge") && p.get("code_challenge_method") !== "S256") {
      return { error: "Error 400: invalid_request. Only S256 code challenges are accepted here." };
    }
    if (this.publishing === "testing" && !this.testUsers.has(as)) {
      return {
        error:
          "Error 403: access_denied. The app has not completed the Google verification process and can only be used by its test users.",
      };
    }
    const target = new URL(redirectUri);
    const requested = (p.get("scope") ?? "").split(/\s+/).filter(Boolean);
    const scopes = this._normaliseScopes(requested);
    if (requested.length === 0 || scopes.length !== requested.length) {
      target.searchParams.set("error", "invalid_scope");
      if (p.get("state")) target.searchParams.set("state", p.get("state"));
      return { redirectUrl: target.toString() };
    }
    if (this._declineConsent) {
      this._declineConsent = false;
      target.searchParams.set("error", "access_denied");
    } else {
      const granted = this._grantOnly ? scopes.filter((s) => this._grantOnly.has(s)) : scopes;
      const code = `4/0A${++this._counter}-mock-code`;
      const offline = p.get("access_type") === "offline";
      const prompts = (p.get("prompt") ?? "").split(/\s+/);
      this._codes.set(code, {
        challenge: p.get("code_challenge"),
        redirectUri,
        clientId: client.id,
        scopes: granted,
        // A refresh token is issued with offline access and an explicit consent, or when
        // this is the first time the user grants this client anything
        refresh: offline && (prompts.includes("consent") || !this._grantedClients.has(client.id)),
        expiresAt: this.now() + CODE_MS,
      });
      target.searchParams.set("code", code);
      target.searchParams.set("scope", this._scopeString(granted));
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
      query: Object.fromEntries(u.searchParams),
      headers,
      body: init.body,
    });

    this._settle();
    if (u.host === TOKEN_HOST) return this._token(method, init.body);
    if (u.host !== API_HOST && u.host !== OPENID_HOST) {
      return driveError(404, "notFound", `Unknown host ${u.host}`);
    }
    try {
      const fault = this._fault(method, u.pathname);
      if (fault?.lostAnswer) {
        await this._dispatch(u, method, headers, init.body);
        throw new Error("Network error: the answer was lost");
      }
      if (fault) return fault;
      return await this._dispatch(u, method, headers, init.body);
    } catch (error) {
      if (error instanceof Reply) return error.response;
      throw error;
    }
  }

  async _dispatch(u, method, headers, body) {
    try {
      const limited = this._limited();
      if (limited) return limited;
      // The URI of a resumable upload is its own authorisation: no token is needed
      const session =
        u.pathname === "/upload/drive/v3/files" &&
        u.searchParams.has("upload_id") &&
        method === "PUT";
      if (session) return await this._uploadChunk(u, headers, body);
      const token = this._authorize(headers);
      if (token instanceof Reply) return token.response;
      if (u.host === OPENID_HOST) return this._userinfo(method, token);
      return await this._api(u, method, headers, body, token);
    } catch (error) {
      if (error instanceof Reply) return error.response;
      throw error;
    }
  }

  _fault(method, pathname) {
    const matches = (rule) => {
      if (rule.method && rule.method !== method) return false;
      if (rule.pathMatch && !decodeURIComponent(pathname).includes(rule.pathMatch)) return false;
      return true;
    };
    const rule = this._failNextQueue.find(matches) ?? this._failEveryRules.find(matches);
    if (!rule) return null;
    const i = this._failNextQueue.indexOf(rule);
    if (i >= 0) this._failNextQueue.splice(i, 1);
    if (rule.lostAnswer) return { lostAnswer: true };
    if (rule.throws) throw new Error(rule.throws === true ? "Network error" : rule.throws);
    const headers = rule.retryAfter != null ? { "Retry-After": String(rule.retryAfter) } : {};
    const reason =
      rule.reason ??
      (rule.status === 403 || rule.status === 429
        ? "rateLimitExceeded"
        : rule.status === 401
          ? "authError"
          : "backendError");
    const message =
      rule.message ??
      (reason === "rateLimitExceeded" || reason === "userRateLimitExceeded"
        ? "Rate Limit Exceeded"
        : rule.status >= 500
          ? "Internal Error"
          : "Injected fault");
    return driveError(rule.status, reason, message, { headers });
  }

  _limited() {
    if (!this._rateLimit) return null;
    const t = this.now();
    this._recent = this._recent.filter((at) => t - at < 1000);
    if (this._recent.length >= this._rateLimit.perSecond) {
      return driveError(
        this._rateLimit.status,
        this._rateLimit.reason,
        "User Rate Limit Exceeded. Rate of requests for user exceed configured project quota.",
      );
    }
    this._recent.push(t);
    return null;
  }

  _authorize(headers) {
    const token = /^Bearer (.+)$/i.exec(headers.authorization ?? "")?.[1];
    const entry = token ? this._accessTokens.get(token) : undefined;
    if (!entry || entry.expiresAt <= this.now()) {
      return new Reply(
        driveError(
          401,
          "authError",
          "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.",
          { location: "Authorization", locationType: "header" },
        ),
      );
    }
    return entry;
  }

  _requireScope(token, scope) {
    if (!token.scopes.has(scope)) {
      throw fail(403, "insufficientPermissions", "Request had insufficient authentication scopes.");
    }
  }

  // ─── Google identity ───────────────────────────────────────────────────────
  _normaliseScopes(scopes) {
    const full = scopes.map((s) => SCOPE_ALIASES[s] ?? s);
    return KNOWN_SCOPES.filter((s) => full.includes(s));
  }
  _scopeString(scopes) {
    return KNOWN_SCOPES.filter((s) => scopes.includes(s)).join(" ");
  }
  _newGrant(scopes) {
    const id = `grant-${++this._counter}`;
    this._grants.set(id, { scopes: new Set(scopes), revoked: false });
    return { id, scopes: new Set(scopes) };
  }

  _idToken(clientId, scopes) {
    const claims = {
      iss: "https://accounts.google.com",
      aud: clientId,
      sub: this.account.sub,
      iat: Math.floor(this.now() / 1000),
      exp: Math.floor(this.now() / 1000) + ACCESS_TOKEN_SECONDS,
      ...(scopes.has(SCOPE_EMAIL) ? { email: this.account.email, email_verified: true } : {}),
      ...(scopes.has(SCOPE_PROFILE)
        ? { name: this.account.name, picture: this.account.picture }
        : {}),
    };
    const part = (o) => base64url(encoder.encode(JSON.stringify(o)));
    return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.mock-signature`;
  }

  _issue({ clientId, grant, refresh }) {
    const n = ++this._counter;
    const access_token = `ya29.mock-access-${n}`;
    this._accessTokens.set(access_token, {
      expiresAt: this.now() + ACCESS_TOKEN_SECONDS * 1000,
      scopes: grant.scopes,
      grantId: grant.id,
      clientId,
    });
    const response = {
      access_token,
      expires_in: ACCESS_TOKEN_SECONDS,
      scope: this._scopeString([...grant.scopes]),
      token_type: "Bearer",
    };
    if (grant.scopes.has("openid")) response.id_token = this._idToken(clientId, grant.scopes);
    if (refresh) {
      const refresh_token = `1//mock-refresh-${n}`;
      const lifetime =
        this.publishing === "testing" ? TESTING_REFRESH_MS : Number.POSITIVE_INFINITY;
      this._refreshTokens.set(refresh_token, {
        grantId: grant.id,
        clientId,
        expiresAt: this.now() + lifetime,
        valid: true,
      });
      const mine = this._refreshByClient.get(clientId) ?? [];
      mine.push(refresh_token);
      while (mine.length > MAX_REFRESH_TOKENS_PER_CLIENT) {
        this._refreshTokens.get(mine.shift()).valid = false; // the oldest silently stops working
      }
      this._refreshByClient.set(clientId, mine);
      this._grantedClients.add(clientId);
      response.refresh_token = refresh_token;
      // ASSUMED: announced in Testing status
      if (this.publishing === "testing") {
        response.refresh_token_expires_in = Math.floor(TESTING_REFRESH_MS / 1000) - 1;
      }
    }
    return response;
  }

  async _token(method, body) {
    const bad = (status, error, description) =>
      respond(status, { error, error_description: description });
    if (method !== "POST") return bad(405, "invalid_request", "POST required");
    // ASSUMED: the Origin header does not matter to Google's token endpoint (Microsoft's refuses it)
    const form = new URLSearchParams(typeof body === "string" ? body : String(body ?? ""));
    const client = Object.values(this.clients).find((c) => c.id === form.get("client_id"));
    if (!client) return bad(401, "invalid_client", "The OAuth client was not found.");
    if (client.secret) {
      // A Desktop client must present its secret (it is not confidential, but it is required)
      if (!form.get("client_secret"))
        return bad(400, "invalid_request", "client_secret is missing.");
      if (form.get("client_secret") !== client.secret) {
        return bad(401, "invalid_client", "Unauthorized");
      }
    }

    if (form.get("grant_type") === "authorization_code") {
      const entry = this._codes.get(form.get("code"));
      this._codes.delete(form.get("code"));
      if (!entry || entry.expiresAt <= this.now() || entry.clientId !== client.id) {
        return bad(400, "invalid_grant", "Bad Request");
      }
      if (entry.redirectUri !== form.get("redirect_uri")) {
        return bad(400, "redirect_uri_mismatch", "Bad Request");
      }
      if (entry.challenge) {
        const challenge = await sha256b64url(form.get("code_verifier") ?? "");
        if (challenge !== entry.challenge)
          return bad(400, "invalid_grant", "Invalid code verifier.");
      }
      const grant = this._newGrant(entry.scopes);
      return respond(200, this._issue({ clientId: client.id, grant, refresh: entry.refresh }), {
        "Cache-Control": "no-store",
      });
    }

    if (form.get("grant_type") === "refresh_token") {
      const entry = this._refreshTokens.get(form.get("refresh_token"));
      const grant = entry && this._grants.get(entry.grantId);
      if (
        !entry?.valid ||
        entry.clientId !== client.id ||
        entry.expiresAt <= this.now() ||
        grant.revoked
      ) {
        return bad(400, "invalid_grant", "Token has been expired or revoked.");
      }
      // Google does not rotate refresh tokens: the same one keeps working, and none is returned
      return respond(
        200,
        this._issue({
          clientId: client.id,
          grant: { id: entry.grantId, scopes: grant.scopes },
          refresh: false,
        }),
        { "Cache-Control": "no-store" },
      );
    }
    return bad(400, "unsupported_grant_type", "Invalid grant_type");
  }

  _userinfo(method, token) {
    if (method !== "GET") return driveError(405, "badRequest", "GET required");
    if (
      !token.scopes.has("openid") &&
      !token.scopes.has(SCOPE_EMAIL) &&
      !token.scopes.has(SCOPE_PROFILE)
    ) {
      return driveError(
        403,
        "insufficientPermissions",
        "Request had insufficient authentication scopes.",
      );
    }
    const a = this.account;
    return respond(200, {
      sub: a.sub,
      ...(token.scopes.has(SCOPE_PROFILE)
        ? { name: a.name, given_name: a.given_name, picture: a.picture }
        : {}),
      ...(token.scopes.has(SCOPE_EMAIL) ? { email: a.email, email_verified: true } : {}),
    });
  }

  // ─── the file tree ─────────────────────────────────────────────────────────
  _newId() {
    const hash = createHash("sha1")
      .update(`noteberg-drive-${++this._idCounter}`)
      .digest("base64url");
    return `1${hash.slice(0, 32)}`;
  }
  _nextVersion() {
    this._version += 1 + (this._version % 3); // rises on every change, but not by one
    return this._version;
  }
  _iso(ms) {
    return new Date(ms).toISOString();
  }
  _alias(id) {
    return id === "appDataFolder" ? this.rootId : id;
  }
  _live(id) {
    this._settle();
    const node = this.nodes.get(this._alias(id));
    return node && node.gone === null ? node : null;
  }
  _snapshot(node) {
    return {
      name: node.name,
      mimeType: node.mimeType,
      parents: node.parents ? [...node.parents] : undefined,
      md5: node.md5,
      size: node.mimeType === FOLDER_MIME ? undefined : node.bytes.length,
      createdTime: node.createdTime,
      modifiedTime: node.modifiedTime,
      version: node.version,
      trashed: node.trashed,
    };
  }
  /** What the search index will know of this node, and from when. */
  _index(node, { immediate = false } = {}) {
    const at = immediate ? this.now() : this.now() + this._lagMs;
    node.history.push({ at, state: this._snapshot(node) });
    // History older than the newest entry that is already visible can never be seen again
    const t = this.now();
    const lastVisible = node.history.findLastIndex((e) => e.at <= t);
    if (lastVisible > 0) node.history.splice(0, lastVisible);
  }
  /** The node as `files.list` sees it now, or null when the index does not know it (yet, or any more). */
  _visible(node) {
    if (node.isRoot) return null;
    if (node.gone !== null && node.gone + this._lagMs <= this.now()) return null;
    let state = null;
    for (const entry of node.history) if (entry.at <= this.now()) state = entry.state;
    return state;
  }

  _createNode({ id, name, mimeType, parents, bytes, createdTime, modifiedTime }, options = {}) {
    const now = this.now();
    const node = {
      id: id ?? this._newId(),
      name: name ?? "Untitled",
      mimeType: mimeType ?? "application/octet-stream",
      parents,
      bytes: new Uint8Array(0),
      md5: null,
      version: this._nextVersion(),
      createdTime: createdTime ?? now,
      modifiedTime: modifiedTime ?? now,
      trashed: false,
      gone: null,
      history: [],
      seq: ++this._seq,
    };
    if (node.mimeType === FOLDER_MIME) node.bytes = new Uint8Array(0);
    else this._setBytes(node, bytes ?? new Uint8Array(0));
    this.nodes.set(node.id, node);
    this._index(node, options);
    return node;
  }
  _setBytes(node, bytes) {
    node.bytes = bytes;
    node.md5 = md5Of(bytes);
    node._sha1 = null;
    node._sha256 = null;
  }
  _used() {
    let total = 0;
    for (const n of this.nodes.values()) if (n.gone === null) total += n.bytes.length;
    return total;
  }
  _checkQuota(extra) {
    if (extra > 0 && this._used() + extra > this.quotaBytes) {
      throw fail(403, "storageQuotaExceeded", "The user's Drive storage quota has been exceeded.");
    }
  }
  /**
   * SEEN on the real service (2026-11-26, two recordings): deleting a folder deletes what is in
   * it, but NOT AT ONCE. Right after the delete a child is still there (readable by ID,
   * `trashed: false`); a second or two later it is gone (404, no longer in the listing).
   * Trashing a folder does the same to its contents once the folder is deleted. The delay is
   * `setCascadeDelay` (default 2 s of the injected clock). ASSUMED: while it lasts, the children
   * show in listings with their old parent.
   */
  _removeNode(node) {
    const t = this.now();
    node.gone = t;
    for (const child of this._childrenOf(node.id)) {
      child.cascadeAt = t + this._cascadeMs;
      this._cascadeBelow(child);
    }
    this._cascading = true; // after the delays are set: looking for children settles what is due
  }
  _cascadeBelow(node) {
    for (const child of this._childrenOf(node.id)) {
      child.cascadeAt = node.cascadeAt;
      this._cascadeBelow(child);
    }
  }
  /** Carry out the cascades that are due. */
  _settle() {
    if (!this._cascading) return;
    const t = this.now();
    let pending = false;
    for (const node of this.nodes.values()) {
      if (node.gone !== null || node.cascadeAt === undefined) continue;
      if (node.cascadeAt <= t) node.gone = node.cascadeAt;
      else pending = true;
    }
    this._cascading = pending;
  }
  /** Live files whose parent is gone: what a folder delete has not taken along (yet). */
  orphans() {
    this._settle();
    return [...this.nodes.values()].filter(
      (n) => n.gone === null && !n.isRoot && !(n.parents ?? []).some((p) => this._live(p)),
    );
  }
  _childrenOf(id) {
    this._settle();
    return [...this.nodes.values()].filter((n) => n.gone === null && n.parents?.includes(id));
  }

  /** The file as the API shows it, with every field it could ask for. */
  _resource(node) {
    const isFolder = node.mimeType === FOLDER_MIME;
    const resource = {
      kind: "drive#file",
      id: node.id,
      name: node.name,
      mimeType: node.mimeType,
      ...(node.parents ? { parents: [...node.parents] } : {}),
      spaces: ["appDataFolder"],
      createdTime: this._iso(node.createdTime),
      modifiedTime: this._iso(node.modifiedTime),
      version: String(node.version),
      trashed: node.trashed,
      explicitlyTrashed: node.trashed,
      ownedByMe: true,
    };
    if (!isFolder) {
      node._sha1 ??= sha1Of(node.bytes);
      node._sha256 ??= sha256Of(node.bytes);
      Object.assign(resource, {
        md5Checksum: node.md5,
        sha1Checksum: node._sha1,
        sha256Checksum: node._sha256,
        size: String(node.bytes.length),
        quotaBytesUsed: String(node.bytes.length),
        originalFilename: node.name,
        headRevisionId: `rev-${node.version}`,
      });
      const dot = node.name.lastIndexOf(".");
      if (dot > 0) resource.fileExtension = node.name.slice(dot + 1);
    }
    return resource;
  }
  /** The same, from what the search index knows. */
  _resourceFromState(id, state) {
    const isFolder = state.mimeType === FOLDER_MIME;
    return {
      kind: "drive#file",
      id,
      name: state.name,
      mimeType: state.mimeType,
      ...(state.parents ? { parents: [...state.parents] } : {}),
      spaces: ["appDataFolder"],
      createdTime: this._iso(state.createdTime),
      modifiedTime: this._iso(state.modifiedTime),
      version: String(state.version),
      trashed: state.trashed,
      explicitlyTrashed: state.trashed,
      ownedByMe: true,
      ...(isFolder
        ? {}
        : {
            md5Checksum: state.md5,
            size: String(state.size),
            quotaBytesUsed: String(state.size),
            originalFilename: state.name,
            headRevisionId: `rev-${state.version}`,
          }),
    };
  }

  // ─── the API ───────────────────────────────────────────────────────────────
  async _api(u, method, headers, body, token) {
    const path = decodeURIComponent(u.pathname);
    const q = u.searchParams;

    if (path === "/drive/v3/about" && method === "GET") return this._about(q, token);
    this._requireScope(token, SCOPE_APPDATA);

    if (path === "/drive/v3/files/generateIds" && method === "GET") {
      const count = Math.min(Number(q.get("count")) || 10, 1000);
      const ids = Array.from({ length: count }, () => {
        const id = this._newId();
        this._reservedIds.add(id);
        return id;
      });
      return respond(200, { kind: "drive#generatedIds", space: q.get("space") ?? "drive", ids });
    }

    if (path === "/drive/v3/files" && method === "GET") return this._list(q);

    if (path === "/drive/v3/files" && method === "POST") {
      const meta = await this._json(body);
      const node = await this._create(meta, null);
      return respond(200, this._projected(node, q));
    }

    const file = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (file) {
      const id = file[1];
      if (method === "GET") return this._get(id, q, headers);
      if (method === "PATCH") return this._patch(id, q, await this._json(body));
      if (method === "DELETE") return this._delete(id);
    }

    if (path === "/upload/drive/v3/files" && method === "POST")
      return this._upload(u, headers, body, null);
    const upload = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (upload && method === "PATCH") return this._upload(u, headers, body, upload[1]);

    return driveError(404, "notFound", `Not Found: ${method} ${path}`);
  }

  async _json(body) {
    try {
      const text = decoder.decode(await bodyBytes(body));
      return text ? JSON.parse(text) : {};
    } catch {
      throw fail(400, "parseError", "Parse Error");
    }
  }

  _fields(q, fallback) {
    return parseMask(q.get("fields") ?? fallback); // SEEN: an empty `fields=` answers {}
  }
  _projected(node, q) {
    return projectFile(this._resource(node), this._fields(q, DEFAULT_FILE_FIELDS));
  }

  _about(q, token) {
    const fields = q.get("fields");
    if (!fields) {
      return driveError(400, "required", "The 'fields' parameter is required for this method.", {
        location: "fields",
        locationType: "parameter",
      });
    }
    // about.get answers to the appdata scope as well (documented)
    this._requireAnyScope(token);
    const tree = parseMask(fields);
    const all = {
      kind: "drive#about",
      user: {
        kind: "drive#user",
        displayName: this.account.name,
        photoLink: this.account.picture,
        me: true,
        permissionId: this.account.sub,
        emailAddress: this.account.email,
      },
      storageQuota: {
        limit: String(this.quotaBytes),
        usage: String(this._used()),
        usageInDrive: String(this._used()),
        usageInDriveTrash: "0",
      },
    };
    const out = {};
    for (const key of Object.keys(tree)) {
      if (!(key in all)) throw badField(key);
      out[key] = all[key];
    }
    return respond(200, out);
  }
  _requireAnyScope(token) {
    if (!token.scopes.has(SCOPE_APPDATA)) {
      throw fail(403, "insufficientPermissions", "Request had insufficient authentication scopes.");
    }
  }

  _get(id, q, headers) {
    const node = this._live(id);
    if (!node) return notFound(id);
    if (q.get("alt") === "media") {
      if (node.mimeType === FOLDER_MIME) {
        return driveError(
          403,
          "fileNotDownloadable",
          "Only files with binary content can be downloaded. Use Export with Docs Editors files.",
          { location: "alt", locationType: "parameter" },
        );
      }
      const range = /^bytes=(\d*)-(\d*)$/.exec(headers.range ?? "");
      if (range) {
        const start =
          range[1] === "" ? Math.max(0, node.bytes.length - Number(range[2])) : Number(range[1]);
        const end =
          range[1] === "" || range[2] === ""
            ? node.bytes.length - 1
            : Math.min(Number(range[2]), node.bytes.length - 1);
        if (start >= node.bytes.length)
          return driveError(416, "requestedRangeNotSatisfiable", "Requested range not satisfiable");
        return respond(206, node.bytes.slice(start, end + 1), {
          "Content-Type": node.mimeType,
          "Content-Range": `bytes ${start}-${end}/${node.bytes.length}`,
        });
      }
      return respond(200, node.bytes.slice(), {
        "Content-Type": node.mimeType,
        "Content-Length": String(node.bytes.length),
      });
    }
    return respond(200, this._projected(node, q));
  }

  _delete(id) {
    const node = this._live(id);
    if (!node) return notFound(id);
    if (node.isRoot) {
      return driveError(403, "forbidden", "The app data folder cannot be deleted.");
    }
    this._removeNode(node);
    return respond(204);
  }

  /** files.update: name, modifiedTime, trashed, and a move through addParents / removeParents. */
  _patch(id, q, meta) {
    const node = this._live(id);
    if (!node) return notFound(id);
    if (node.isRoot) return driveError(403, "forbidden", "The app data folder cannot be changed.");
    if (meta.name !== undefined) node.name = String(meta.name);
    if (meta.mimeType !== undefined && node.mimeType !== FOLDER_MIME) node.mimeType = meta.mimeType;
    if (meta.trashed !== undefined) node.trashed = Boolean(meta.trashed);
    for (const parent of (q.get("removeParents") ?? "").split(",").filter(Boolean)) {
      node.parents = (node.parents ?? []).filter((p) => p !== this._alias(parent));
    }
    for (const parent of (q.get("addParents") ?? "").split(",").filter(Boolean)) {
      const target = this._live(parent);
      if (!target) return notFound(parent);
      if (target.mimeType !== FOLDER_MIME) {
        return driveError(403, "cannotAddParent", "The specified parent is not a folder.");
      }
      // A folder cannot move into itself or below itself
      for (let at = target; at; at = this._live(at.parents?.[0] ?? "")) {
        if (at.id === node.id) {
          return driveError(
            403,
            "cannotAddParent",
            "A folder cannot be moved into itself or its descendants.",
          );
        }
      }
      node.parents = [...(node.parents ?? []), target.id];
    }
    // ASSUMED: any metadata change sets modifiedTime to now unless the request gives one
    node.modifiedTime = meta.modifiedTime ? Date.parse(meta.modifiedTime) : this.now();
    node.version = this._nextVersion();
    this._index(node);
    return respond(200, this._projected(node, q));
  }

  // ─── creating and uploading ────────────────────────────────────────────────
  async _create(meta, bytes) {
    const parentIds = (meta.parents ?? []).map((p) => this._alias(p));
    if (parentIds.length === 0) {
      // ASSUMED: without a parent the file would land in "My Drive", which the appdata scope cannot touch
      // SEEN: 403 insufficientFilePermissions
      throw fail(
        403,
        "insufficientFilePermissions",
        "The user does not have sufficient permissions for this file.",
      );
    }
    if (parentIds.length > 1) {
      throw fail(403, "cannotAddParent", "A file can have only one parent.");
    }
    const parent = this._live(parentIds[0]);
    if (!parent) throw new Reply(notFound(meta.parents[0]));
    if (parent.mimeType !== FOLDER_MIME) {
      throw fail(403, "parentNotAFolder", "The specified parent is not a folder."); // SEEN
    }
    if (meta.id !== undefined) {
      // A chosen ID has to come from generateIds, and is used once (also after a delete)
      if (!this._reservedIds.has(meta.id)) {
        throw fail(400, "fileIdNotUsable", "The provided file ID is not usable.", {
          location: "file.id",
          locationType: "other",
        }); // SEEN
      }
      if (this.nodes.has(meta.id)) {
        throw fail(409, "fileIdInUse", "A file already exists with the provided ID."); // SEEN
      }
    }
    this._checkQuota(bytes?.length ?? 0);
    return this._createNode({
      id: meta.id,
      name: meta.name,
      mimeType: meta.mimeType,
      parents: [parent.id],
      bytes,
      createdTime: meta.createdTime ? Date.parse(meta.createdTime) : undefined,
      modifiedTime: meta.modifiedTime ? Date.parse(meta.modifiedTime) : undefined,
    });
  }

  _updateContent(node, meta, bytes) {
    if (node.mimeType === FOLDER_MIME) {
      throw fail(403, "cannotModifyContent", "The content of a folder cannot be changed.");
    }
    this._checkQuota(bytes.length - node.bytes.length);
    this._setBytes(node, bytes);
    if (meta.name !== undefined) node.name = String(meta.name);
    node.modifiedTime = meta.modifiedTime ? Date.parse(meta.modifiedTime) : this.now();
    node.version = this._nextVersion();
    this._index(node);
  }

  async _upload(u, headers, body, id) {
    const type = u.searchParams.get("uploadType");
    if (!["media", "multipart", "resumable"].includes(type ?? "")) {
      return driveError(
        400,
        "badRequest",
        "Bad Request: uploadType must be media, multipart or resumable.",
        {
          location: "uploadType",
          locationType: "parameter",
        },
      );
    }
    const node = id ? this._live(id) : null;
    if (id && !node) return notFound(id);

    if (type === "resumable") {
      const meta = await this._json(body);
      const total = headers["x-upload-content-length"];
      const sessionId = `AEnB2U${++this._counter}mock${this._idCounter}`;
      this._sessions.set(sessionId, {
        id,
        meta,
        query: u.searchParams,
        parts: [],
        received: 0,
        total: total === undefined ? null : Number(total),
        expiresAt: this.now() + SESSION_MS,
        done: null,
      });
      return respond(200, undefined, {
        Location: `https://${API_HOST}/upload/drive/v3/files?uploadType=resumable&upload_id=${sessionId}`,
        "X-GUploader-UploadID": sessionId,
        "Content-Length": "0",
      });
    }

    const bytes = await bodyBytes(body);
    let meta = {};
    let content = bytes;
    if (type === "multipart") {
      const parsed = parseMultipart(bytes, headers["content-type"]);
      if (!parsed)
        return driveError(400, "badContent", "Bad Request: the multipart body is malformed.");
      meta = parsed.metadata;
      content = parsed.media;
      meta.mimeType ??= parsed.mediaType ?? undefined;
    }
    if (node) {
      this._updateContent(node, meta, content);
      return respond(200, this._projected(node, u.searchParams));
    }
    const created = await this._create(meta, content);
    return respond(200, this._projected(created, u.searchParams));
  }

  /** PUT to a resumable session. */
  async _uploadChunk(u, headers, body) {
    const sessionId = u.searchParams.get("upload_id");
    const session = this._sessions.get(sessionId);
    if (!session || session.expiresAt <= this.now()) {
      return driveError(404, "notFound", "Not Found");
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(headers["content-range"] ?? "");
    const status = /^bytes \*\/(\d+|\*)$/.exec(headers["content-range"] ?? "");
    const incomplete = () =>
      respond(308, undefined, {
        ...(session.received > 0 ? { Range: `bytes=0-${session.received - 1}` } : {}),
        "Content-Length": "0",
      });

    // SEEN: after a chunk was refused for its size, the session keeps answering with that
    // refusal, also to a valid chunk and to a status query: it has to be started again
    if (session.broken) return session.broken();
    if (session.done) return respond(200, session.done);
    if (status) return incomplete(); // "how far did you get?"
    if (!range) {
      // A whole upload in one request, without a Content-Range
      const bytes = await bodyBytes(body);
      return this._finishSession(session, bytes);
    }
    const [start, end] = [Number(range[1]), Number(range[2])];
    const total = range[3] === "*" ? null : Number(range[3]);
    const chunk = await bodyBytes(body);
    if (start > session.received) {
      // SEEN: a chunk that starts beyond what was received is a 503 (!) with this text
      return respond(
        503,
        `Invalid request.  According to the Content-Range header, the upload offset is ${start} byte(s), which exceeds already uploaded size of ${session.received} byte(s).`,
        { "Content-Type": "text/plain; charset=utf-8" },
      );
    }
    if (start !== session.received || chunk.length !== end - start + 1) {
      // ASSUMED: a chunk that starts before the end of what was received, or whose length
      // does not match its range, is refused
      return driveError(
        400,
        "badRequest",
        "Bad Request: the chunk does not continue where the upload stopped.",
      );
    }
    const last = total !== null && end + 1 === total;
    // SEEN: a chunk before the last one must be at least 256 KiB. ASSUMED: and a multiple of it
    // (Google only "recommends" that)
    if (!last && (chunk.length < KIB256 || chunk.length % KIB256 !== 0)) {
      const refuse = () =>
        respond(
          400,
          `Invalid request.  The number of bytes uploaded is required to be equal or greater than 262144, except for the final request (it's recommended to be the exact multiple of 262144).  The received request contained ${chunk.length} bytes, which does not meet this requirement.`,
          { "Content-Type": "text/plain; charset=utf-8" },
        );
      session.broken = refuse;
      return refuse();
    }
    session.parts.push(chunk);
    session.received += chunk.length;
    if (!last) return incomplete();
    const all = new Uint8Array(session.received);
    let offset = 0;
    for (const part of session.parts) {
      all.set(part, offset);
      offset += part.length;
    }
    return this._finishSession(session, all);
  }

  async _finishSession(session, bytes) {
    let node;
    try {
      if (session.id) {
        node = this._live(session.id);
        if (!node) return notFound(session.id);
        this._updateContent(node, session.meta, bytes);
      } else {
        node = await this._create(session.meta, bytes);
      }
    } catch (error) {
      if (error instanceof Reply) return error.response;
      throw error;
    }
    session.done = this._projected(node, session.query);
    session.parts = [];
    return respond(200, session.done);
  }

  // ─── listing ───────────────────────────────────────────────────────────────
  _list(q) {
    const tree = this._fields(q, DEFAULT_LIST_FIELDS);
    const known = ["kind", "nextPageToken", "incompleteSearch", "files"];
    for (const key of Object.keys(tree))
      if (!known.includes(key) && key !== "*") throw badField(key);
    const fileTree = tree.files && tree.files !== true ? tree.files : { id: true };

    const spaces = (q.get("spaces") ?? "drive").split(",");
    // SEEN: with the appdata scope alone, asking for another space is refused
    if (!spaces.includes("appDataFolder")) {
      throw fail(
        403,
        "insufficientScopes",
        "The granted scopes do not give access to all of the requested spaces.",
        { location: "spaces", locationType: "parameter" },
      );
    }
    const test = compileQuery(q.get("q"), (id) => {
      const parent = this._alias(id);
      // SEEN: an ID that never existed is a 404 with an empty ID in the message; a folder that
      // was deleted lists as empty (200)
      if (!this.nodes.has(parent)) {
        throw fail(404, "notFound", "File not found: .", {
          location: "fileId",
          locationType: "parameter",
        });
      }
      return parent;
    });

    const orderBy = q.get("orderBy");
    const candidates = [...this.nodes.values()]
      .map((node) => ({ node, state: this._visible(node) }))
      .filter(({ state }) => state && test(state));
    if (orderBy) {
      const keys = orderBy.split(",").map((part) => {
        const [key, dir] = part.trim().split(/\s+/);
        if (
          ![
            "createdTime",
            "folder",
            "modifiedTime",
            "name",
            "name_natural",
            "quotaBytesUsed",
            "recency",
            "starred",
            "viewedByMeTime",
            "sharedWithMeTime",
            "modifiedByMeTime",
          ].includes(key)
        ) {
          throw fail(400, "invalidSortField", "Invalid Value", {
            location: "orderBy",
            locationType: "parameter",
          });
        }
        return { key, desc: dir === "desc" };
      });
      const value = (state, key) =>
        key === "folder"
          ? state.mimeType === FOLDER_MIME
            ? 0
            : 1
          : key === "name" || key === "name_natural"
            ? state.name.toLowerCase()
            : key === "quotaBytesUsed"
              ? (state.size ?? 0)
              : (state[key] ?? 0);
      candidates.sort((a, b) => {
        for (const { key, desc } of keys) {
          const [x, y] = [value(a.state, key), value(b.state, key)];
          if (x !== y) return (x < y ? -1 : 1) * (desc ? -1 : 1);
        }
        return a.node.id < b.node.id ? -1 : 1;
      });
    } else {
      // No order is promised; this one has nothing to do with creation order
      candidates.sort((a, b) => (a.node.id < b.node.id ? -1 : 1));
    }

    const requested = Number(q.get("pageSize")) || DEFAULT_PAGE_SIZE;
    if (requested < 1)
      throw fail(400, "invalidParameter", "Invalid Value", {
        location: "pageSize",
        locationType: "parameter",
      });
    if (requested > MAX_PAGE_SIZE) {
      // SEEN: not clamped, refused
      throw fail(
        400,
        "invalidParameter",
        `Invalid value '${requested}'. Values must be within the range: [value: 1
, value: ${MAX_PAGE_SIZE}
]`,
        { location: "page_size", locationType: "parameter" },
      );
    }
    const size = Math.min(requested, this._pageSize);
    const signature = `${q.get("q") ?? ""}|${spaces.join(",")}|${orderBy ?? ""}`;
    let offset = 0;
    if (q.get("pageToken")) {
      try {
        const token = JSON.parse(
          decoder.decode(
            Uint8Array.from(atob(q.get("pageToken").replace(/-/g, "+").replace(/_/g, "/")), (c) =>
              c.charCodeAt(0),
            ),
          ),
        );
        if (token.s !== signature) throw new Error("other query");
        offset = token.o;
      } catch {
        throw fail(400, "invalidParameter", "Invalid Value", {
          location: "pageToken",
          locationType: "parameter",
        });
      }
    }
    const page = candidates.slice(offset, offset + size);
    const result = {
      kind: "drive#fileList",
      incompleteSearch: false,
      files: page.map(({ node, state }) =>
        projectFile(this._resourceFromState(node.id, state), fileTree),
      ),
    };
    if (offset + size < candidates.length) {
      result.nextPageToken = base64url(
        encoder.encode(JSON.stringify({ s: signature, o: offset + size })),
      );
    }
    const out = {};
    for (const key of tree["*"] ? Object.keys(result) : Object.keys(tree)) {
      if (key in result) out[key] = result[key];
    }
    return respond(200, out);
  }

  // ─── what a sync story needs to look at (same names as the other mocks) ────
  /** engine path ("/NoteBerg/notebooks/...") -> path relative to the app data folder */
  _rel(enginePath) {
    return enginePath.replace(/^\/NoteBerg\/?/, "");
  }
  /** The oldest of several same-named children (creation time, then ID): what a deterministic provider picks. */
  _pick(candidates) {
    return [...candidates].sort(
      (a, b) => a.createdTime - b.createdTime || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )[0];
  }
  _children(parentId, name) {
    return this._childrenOf(parentId).filter((n) => n.name === name);
  }
  _resolve(rel) {
    let current = this.nodes.get(this.rootId);
    for (const part of rel.split("/").filter(Boolean)) {
      const next = this._pick(this._children(current.id, part));
      if (!next) return null;
      current = next;
    }
    return current;
  }
  _ensureFolders(parts) {
    let current = this.nodes.get(this.rootId);
    for (const part of parts) {
      let next = this._pick(
        this._children(current.id, part).filter((n) => n.mimeType === FOLDER_MIME),
      );
      next ??= this._createNode(
        { name: part, mimeType: FOLDER_MIME, parents: [current.id] },
        { immediate: true },
      );
      current = next;
    }
    return current;
  }

  get files() {
    return {
      get: (enginePath) => {
        const node = this._resolve(this._rel(enginePath));
        if (!node || node.mimeType === FOLDER_MIME) return undefined;
        return { isCollection: false, content: decoder.decode(node.bytes), etag: node.md5 };
      },
      delete: (enginePath) => {
        const node = this._resolve(this._rel(enginePath));
        if (node && !node.isRoot) this._removeNode(node);
      },
    };
  }
  /** The exact bytes of a file, or null. */
  bytesOf(enginePath) {
    const node = this._resolve(this._rel(enginePath));
    return node && node.mimeType !== FOLDER_MIME ? node.bytes : null;
  }
  has(enginePath) {
    return this._resolve(this._rel(enginePath)) !== null;
  }
  /** The ID of what the path names (the oldest, if there are several), or null. */
  idOf(enginePath) {
    return this._resolve(this._rel(enginePath))?.id ?? null;
  }
  /** How many live files or folders carry the last name of this path in its folder. */
  countNamed(enginePath) {
    const parts = this._rel(enginePath).split("/").filter(Boolean);
    const name = parts.pop();
    const parent = this._resolve(parts.join("/"));
    return parent ? this._children(parent.id, name).length : 0;
  }
  seed(enginePath, content) {
    const parts = this._rel(enginePath).split("/").filter(Boolean);
    const name = parts.pop();
    const parent = this._ensureFolders(parts);
    const bytes = typeof content === "string" ? encoder.encode(content) : content;
    const existing = this._pick(
      this._children(parent.id, name).filter((n) => n.mimeType !== FOLDER_MIME),
    );
    if (existing) {
      this._setBytes(existing, bytes);
      existing.version = this._nextVersion();
      existing.modifiedTime = this.now();
      this._index(existing, { immediate: true });
      return;
    }
    this._createNode({ name, parents: [parent.id], bytes }, { immediate: true });
  }
  seedFolder(enginePath) {
    this._ensureFolders(this._rel(enginePath).split("/").filter(Boolean));
  }
  /**
   * What a second device did at the same moment: another file or folder with the
   * same name in the same folder. Returns the new ID.
   */
  injectDuplicate(enginePath, content = "") {
    const parts = this._rel(enginePath).split("/").filter(Boolean);
    const name = parts.pop();
    const parent = this._resolve(parts.join("/"));
    if (!parent) throw new Error(`injectDuplicate: no folder for ${enginePath}`);
    const original = this._pick(this._children(parent.id, name));
    const isFolder = original?.mimeType === FOLDER_MIME;
    return this._createNode(
      {
        name,
        mimeType: isFolder ? FOLDER_MIME : undefined,
        parents: [parent.id],
        bytes: isFolder
          ? undefined
          : typeof content === "string"
            ? encoder.encode(content)
            : content,
      },
      { immediate: true },
    ).id;
  }
  /** A file directly in the folder with this ID (also in the duplicate of a folder, which a path cannot name). Returns its ID. */
  seedChild(parentId, name, content = "") {
    const bytes = typeof content === "string" ? encoder.encode(content) : content;
    return this._createNode({ name, parents: [parentId], bytes }, { immediate: true }).id;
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
export function wireDriveServer(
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
}
