// @vitest-environment node
/**
 * The OneDrive provider against the REAL OneDrive. Opt-in: skipped unless
 * ONEDRIVE_LIVE_TOKEN_FILE names a login made with scripts/onedrive-live-login.mjs.
 *
 *   node scripts/onedrive-live-login.mjs <token-file>        (once, in a browser)
 *   ONEDRIVE_LIVE_TOKEN_FILE=<token-file> npx vitest run \
 *     src/modules/sync_providers/onedrive/onedriveProvider.live.test.js
 *
 * It runs the same provider contract as the mock-based tests. Every test works in
 * a throwaway sub-folder of the app folder (`_live-...`, provider option
 * `baseFolder`) that is deleted afterwards, so real notes are never touched.
 *
 * With ONEDRIVE_LIVE_RECORD=<file>, it also writes what the real service answered
 * to the calls the mock imitates, to compare with mockGraphServer.js.
 *
 * Why it matters: the mock is only as good as its resemblance to the real service.
 * Anything this finds that the mock does differently is a bug in the mock.
 */
import { writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeProviderContract } from "../__contract__/providerContract.js";
import { AuthError } from "../oauth/tokenStore.js";
import { createLiveSession } from "./liveTestSupport.js";
import { createOneDriveProvider } from "./onedriveProvider.js";

const TOKEN_FILE = process.env.ONEDRIVE_LIVE_TOKEN_FILE;
const RECORD_FILE = process.env.ONEDRIVE_LIVE_RECORD;
const GRAPH = "https://graph.microsoft.com/v1.0";
const APPROOT = `${GRAPH}/me/drive/special/approot`;

// The Tauri plugin is not used here: the live session talks through Node's fetch
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const enc = (rel) => rel.split("/").map(encodeURIComponent).join("/");

/** Everything the contract needs, over the real service. */
async function liveHarness() {
  const session = createLiveSession(TOKEN_FILE);
  const baseFolder = `_live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let signedOut = false;
  let requests = 0;
  let pageSize = 200;
  const nextFaults = [];
  let everyFault = null;

  // What the provider is given: real HTTP, with faults it can be told to meet, and a
  // token store that "signs out" without destroying the saved login
  const http = async (url, init = {}) => {
    requests++;
    const isWrite = (init.method ?? "GET") === "PUT" && url.startsWith(GRAPH);
    const fault = isWrite ? (nextFaults.shift() ?? everyFault) : null;
    if (fault) {
      const headers = fault.retryAfter != null ? { "Retry-After": String(fault.retryAfter) } : {};
      return new Response(JSON.stringify({ error: { code: "injected", message: "Injected" } }), {
        status: fault.status,
        headers,
      });
    }
    return session.http(url, init);
  };
  const tokenStore = {
    isSignedIn: async () => !signedOut && session.tokenStore.isSignedIn(),
    getAccessToken: async (options) => {
      if (signedOut) throw new AuthError("not_signed_in", "Not authenticated");
      return session.tokenStore.getAccessToken(options);
    },
    signOut: async () => {
      signedOut = true;
    },
  };
  const makeProvider = (options = {}) =>
    createOneDriveProvider({
      http,
      tokenStore,
      baseFolder,
      retryDelayMs: 0,
      listPageSize: () => pageSize,
      ...options,
    });
  const provider = makeProvider();

  // Independent access, for what the contract needs to look at or set up directly
  const raw = async (method, rel, { suffix = "", headers = {}, body } = {}) => {
    const token = await session.tokenStore.getAccessToken();
    const path = rel ? `${baseFolder}/${rel}` : baseFolder;
    return session.http(`${APPROOT}:/${enc(path)}:${suffix}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...headers },
      body,
    });
  };
  const relOf = (p) => p.replace(/^\/NoteBerg\/?/, "");
  const ensureFolders = async (rel) => {
    await provider.mkdir("/NoteBerg"); // creates the base folder
    let at = "";
    for (const part of rel.split("/").filter(Boolean)) {
      at = at ? `${at}/${part}` : part;
      await provider.mkdir(`/NoteBerg/${at}`);
    }
  };
  const download = async (path) => {
    const meta = await raw("GET", relOf(path), {
      suffix: "?$select=file,@microsoft.graph.downloadUrl",
    });
    if (!meta.ok) return null;
    // The real service sometimes leaves the link out right after a write (seen live)
    const link = (await meta.json())["@microsoft.graph.downloadUrl"];
    const res = link
      ? await session.http(link)
      : await raw("GET", relOf(path), { suffix: "/content" });
    if (!res.ok) return null;
    return new Uint8Array(await res.arrayBuffer());
  };

  return {
    provider,
    makeProvider,
    seedFolder: (path) => ensureFolders(relOf(path)),
    seed: async (path, content) => {
      const rel = relOf(path);
      await ensureFolders(rel.split("/").slice(0, -1).join("/"));
      const res = await raw("PUT", rel, { suffix: "/content", body: content });
      if (!res.ok) throw new Error(`seed ${path}: ${res.status}`);
    },
    stored: async (path) => {
      const bytes = await download(path);
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
    storedBytes: download,
    has: async (path) => (await raw("GET", relOf(path), { suffix: "?$select=id" })).ok,
    failNextWrite: (fault) => nextFaults.push(fault),
    failEveryWrite: (fault) => {
      everyFault = fault;
    },
    clearFaults: () => {
      nextFaults.length = 0;
      everyFault = null;
    },
    setPageSize: (n) => {
      pageSize = n;
    },
    requestCount: () => requests,
    signOut: async () => tokenStore.signOut(),
    dispose: async () => {
      try {
        await provider.destroyBaseFolder();
      } catch (error) {
        console.warn(`[live] could not remove ${baseFolder}:`, error.message);
      }
    },
  };
}

describe.skipIf(!TOKEN_FILE)("OneDrive (live)", () => {
  describeProviderContract("the real OneDrive", liveHarness, {
    describe,
    it: (name, fn) => it(name, fn, 120_000),
    beforeEach: (fn) => beforeEach(fn, 120_000),
    afterEach: (fn) => afterEach(fn, 120_000),
  });
});

// ─── what the real service answered, for comparing with the mock ─────────────
describe.skipIf(!TOKEN_FILE || !RECORD_FILE)("OneDrive (live): recordings", () => {
  const recordings = {};
  afterAll(() => writeFileSync(RECORD_FILE, JSON.stringify(recordings, null, 2)));

  it("records the answers the mock imitates", async () => {
    const session = createLiveSession(TOKEN_FILE);
    const base = `_rec-${Date.now()}`;
    const token = await session.tokenStore.getAccessToken();
    const auth = { Authorization: `Bearer ${token}` };
    const call = async (name, method, url, { headers = {}, body, rawText = false } = {}) => {
      const res = await session.http(url, { method, headers: { ...auth, ...headers }, body });
      let payload = null;
      const text = await res.text();
      try {
        payload = JSON.parse(text);
      } catch {
        payload = rawText ? text.slice(0, 200) : null;
      }
      recordings[name] = {
        status: res.status,
        headers: Object.fromEntries(
          [...res.headers.entries()].filter(([k]) =>
            ["etag", "retry-after", "content-type", "location", "x-ms-ags-diagnostic"].includes(k),
          ),
        ),
        body: payload,
      };
      return { res, payload };
    };
    const item = (rel, suffix = "") => `${APPROOT}:/${enc(`${base}/${rel}`)}:${suffix}`;

    await call("me", "GET", `${GRAPH}/me`);
    await call("approot", "GET", APPROOT);
    await call("createBase", "POST", `${APPROOT}/children`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: base, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }),
    });
    await call("createBaseAgain", "POST", `${APPROOT}/children`, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: base, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }),
    });
    const created = await call("putNew", "PUT", item("a/b/file.txt", "/content"), { body: "one" });
    await call("putExisting", "PUT", item("a/b/file.txt", "/content"), { body: "two" });
    await call("putWrongIfMatch", "PUT", item("a/b/file.txt", "/content"), {
      headers: { "If-Match": '"bogus"' },
      body: "x",
    });
    await call("putRightIfMatch", "PUT", item("a/b/file.txt", "/content"), {
      headers: {
        "If-Match": (await (await session.http(item("a/b/file.txt"), { headers: auth })).json())
          .eTag,
      },
      body: "three",
    });
    await call("putIfMatchOnMissing", "PUT", item("a/b/missing.txt", "/content"), {
      headers: { "If-Match": '"{00000000-0000-0000-0000-000000000000},1"' },
      body: "x",
    });
    await call(
      "putConflictFail",
      "PUT",
      `${item("a/b/file.txt", "/content")}?@microsoft.graph.conflictBehavior=fail`,
      {
        body: "x",
      },
    );
    await call(
      "putConflictFailNew",
      "PUT",
      `${item("a/b/new-fail.txt", "/content")}?@microsoft.graph.conflictBehavior=fail`,
      {
        body: "x",
      },
    );
    await call("putCaseInsensitive", "PUT", item("a/B/FILE.TXT", "/content"), { body: "case" });
    await call(
      "metadata",
      "GET",
      item("a/b/file.txt", "?$select=id,eTag,size,file,@microsoft.graph.downloadUrl"),
    );
    await call("metadataFolder", "GET", item("a/b", "?$select=id,folder"));
    await call("metadataMissing", "GET", item("a/nope.txt"));
    for (let i = 0; i < 5; i++)
      await call(`seed${i}`, "PUT", item(`list/f${i}.txt`, "/content"), { body: "x" });
    await call(
      "childrenTop2",
      "GET",
      item("list", "/children?$top=2&$select=id,name,eTag,size,lastModifiedDateTime,folder,file"),
    );
    await call("childrenMissing", "GET", item("nowhere", "/children"));
    await call("mkdirChild", "POST", item("list", "/children"), {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "sub",
        folder: {},
        "@microsoft.graph.conflictBehavior": "fail",
      }),
    });
    await call("mkdirChildAgain", "POST", item("list", "/children"), {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "sub",
        folder: {},
        "@microsoft.graph.conflictBehavior": "fail",
      }),
    });
    await call("mkdirMissingParent", "POST", item("nowhere", "/children"), {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "sub",
        folder: {},
        "@microsoft.graph.conflictBehavior": "fail",
      }),
    });
    const session1 = await call(
      "uploadSessionCreate",
      "POST",
      item("big.bin", "/createUploadSession"),
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": "replace" } }),
      },
    );
    const uploadUrl = session1.payload?.uploadUrl;
    if (uploadUrl) {
      const chunk = 327_680;
      const total = chunk * 2 + 10;
      const put = (start, bytes) =>
        session.http(uploadUrl, {
          method: "PUT",
          headers: {
            "Content-Length": String(bytes.length),
            "Content-Range": `bytes ${start}-${start + bytes.length - 1}/${total}`,
          },
          body: new Blob([bytes]),
        });
      const r1 = await put(0, new Uint8Array(chunk));
      recordings.uploadChunk1 = { status: r1.status, body: await r1.json().catch(() => null) };
      const bad = await put(chunk * 2, new Uint8Array(10)); // skips a chunk
      recordings.uploadChunkSkipped = {
        status: bad.status,
        body: await bad.json().catch(() => null),
      };
      const r2 = await put(chunk, new Uint8Array(chunk));
      recordings.uploadChunk2 = { status: r2.status, body: await r2.json().catch(() => null) };
      const r3 = await put(chunk * 2, new Uint8Array(10));
      recordings.uploadChunkFinal = { status: r3.status, body: await r3.json().catch(() => null) };
    }
    await call("deleteFile", "DELETE", item("a/b/file.txt"));
    await call("deleteMissing", "DELETE", item("a/b/file.txt"));
    await call("badToken", "GET", `${GRAPH}/me`, {
      headers: { Authorization: "Bearer not-a-token" },
    });
    await call("deleteBase", "DELETE", `${APPROOT}:/${enc(base)}:`);
    expect(created.res.status).toBeLessThan(300);
  }, 300_000);
});
