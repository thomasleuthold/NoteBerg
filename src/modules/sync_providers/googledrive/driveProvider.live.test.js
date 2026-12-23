// @vitest-environment node
/**
 * The Google Drive provider against the REAL Google Drive. Opt-in: skipped unless
 * GOOGLE_LIVE_TOKEN_FILE names a login made with scripts/google-live-login.mjs.
 *
 *   node scripts/google-live-login.mjs <token-file>
 *   GOOGLE_LIVE_TOKEN_FILE=<token-file> \
 *     npx vitest run src/modules/sync_providers/googledrive/driveProvider.live.test.js
 *
 * The Desktop client's secret is read from the git-ignored secrets/google-desktop-client.json
 * (see liveTestSupport.js for the other ways).
 *
 * Two parts:
 *  1. The shared provider contract, over the real service. Every test works in a
 *     throwaway folder of the app data folder (`_live-...`, provider option
 *     `baseFolder`) that is deleted afterwards, so real notes are never touched.
 *  2. With GOOGLE_LIVE_RECORD=<file>: recordings. It asks the real service every
 *     question the mock had to ASSUME an answer to (mockDriveServer.js, the
 *     ASSUMED lines) and writes what came back, including how long the listing
 *     takes to show a new file. Compare the file with the mock; a difference is a
 *     bug in the mock (or the provider).
 *
 * The listing of Drive lags behind writes. The harness looks at the server
 * through that listing too, so it waits up to a few seconds for something to
 * show before it says "not there": a check that expects something to be absent
 * takes that long.
 */
import { writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeProviderContract } from "../__contract__/providerContract.js";
import { AuthError } from "../oauth/tokenStore.js";
import { createDriveProvider } from "./driveProvider.js";
import { createGoogleLiveSession } from "./liveTestSupport.js";

const TOKEN_FILE = process.env.GOOGLE_LIVE_TOKEN_FILE;
const RECORD_FILE = process.env.GOOGLE_LIVE_RECORD;
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const FOLDER = "application/vnd.google-apps.folder";

// The Tauri plugin is not used here: the live session talks through Node's fetch
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (s) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

async function pollFor(fn, { timeoutMs = 4000, stepMs = 250 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() >= until) return null;
    await sleep(stepMs);
  }
}

/** Everything the contract needs, over the real service. */
async function liveHarness() {
  const session = createGoogleLiveSession(TOKEN_FILE);
  const baseFolder = `_live-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  let signedOut = false;
  let requests = 0;
  let pageSize = 1000;
  const nextFaults = [];
  let everyFault = null;

  // What the provider is given: real HTTP, with faults it can be told to meet, and a
  // token store that "signs out" without destroying the saved login
  const http = async (url, init = {}) => {
    requests++;
    const method = init.method ?? "GET";
    const isWrite = url.startsWith(`${UPLOAD}/`) && ["POST", "PATCH", "PUT"].includes(method);
    const fault = isWrite ? (nextFaults.shift() ?? everyFault) : null;
    if (fault) {
      const headers = fault.retryAfter != null ? { "Retry-After": String(fault.retryAfter) } : {};
      const reason = fault.status === 429 ? "rateLimitExceeded" : "backendError";
      return new Response(
        JSON.stringify({
          error: {
            code: fault.status,
            message: "Injected",
            errors: [{ reason, domain: "global" }],
          },
        }),
        { status: fault.status, headers },
      );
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
    createDriveProvider({
      http,
      tokenStore,
      baseFolder,
      retryDelayMs: 0,
      listPageSize: () => pageSize,
      ...options,
    });
  const provider = makeProvider();

  // Independent access, for what the contract needs to look at or set up directly
  const raw = async (method, path, { query = {}, headers = {}, body } = {}) => {
    const token = await session.tokenStore.getAccessToken();
    const url = `${API}${path}?${new URLSearchParams(query)}`;
    return session.http(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...headers },
      body,
    });
  };
  const relOf = (p) => p.replace(/^\/NoteBerg\/?/, "");
  const childNamed = async (parentId, name) => {
    const res = await raw("GET", "/files", {
      query: {
        spaces: "appDataFolder",
        q: `${quote(parentId)} in parents and name = ${quote(name)} and trashed = false`,
        fields: "files(id,name,mimeType)",
        pageSize: "100",
      },
    });
    if (!res.ok) throw new Error(`look for ${name}: ${res.status}`);
    return (await res.json()).files.find((f) => f.name === name)?.id ?? null;
  };
  const rootId = async () => {
    const res = await raw("GET", "/files/appDataFolder", { query: { fields: "id" } });
    return (await res.json()).id;
  };
  /** The ID at a path below the base folder, once the listing shows it (or null). */
  const resolve = async (rel) => {
    let id = await pollFor(async () => childNamed(await rootId(), baseFolder));
    for (const part of rel.split("/").filter(Boolean)) {
      if (!id) return null;
      const parent = id;
      id = await pollFor(() => childNamed(parent, part));
    }
    return id;
  };
  const download = async (path) => {
    const id = await resolve(relOf(path));
    if (!id) return null;
    const res = await raw("GET", `/files/${id}`, { query: { alt: "media" } });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  };
  const ensureFolders = async (rel) => {
    await provider.mkdir("/NoteBerg"); // creates the base folder
    let at = "";
    for (const part of rel.split("/").filter(Boolean)) {
      at = at ? `${at}/${part}` : part;
      await provider.mkdir(`/NoteBerg/${at}`);
    }
  };

  return {
    provider,
    makeProvider,
    seedFolder: (path) => ensureFolders(relOf(path)),
    // Through the provider, so that what is seeded is visible to it at once; the lag
    // against another device's writes is what the recordings measure
    seed: async (path, content) => {
      await ensureFolders(relOf(path).split("/").slice(0, -1).join("/"));
      await provider.write(path, content);
    },
    stored: async (path) => {
      const bytes = await download(path);
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
    storedBytes: download,
    has: async (path) => (await resolve(relOf(path))) !== null,
    /** The ID at a path, once the listing shows it. */
    idOf: (path) => resolve(relOf(path)),
    /** Is there a file with this ID (by ID: no lag)? */
    idExists: async (id) =>
      (await raw("GET", `/files/${id}`, { query: { fields: "id,trashed" } })).ok,
    /** Create a file or folder directly, bypassing the provider: what another device would do. */
    createRaw: async ({ name, parentId, content = "", folder = false }) => {
      const meta = { name, parents: [parentId], ...(folder ? { mimeType: FOLDER } : {}) };
      const res = folder
        ? await raw("POST", "/files", {
            query: { fields: "id" },
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(meta),
          })
        : await session.http(`${UPLOAD}/files?uploadType=multipart&fields=id`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${await session.tokenStore.getAccessToken()}`,
              "Content-Type": "multipart/related; boundary=nbraw",
            },
            body: `--nbraw\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--nbraw\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--nbraw--`,
          });
      if (!res.ok) throw new Error(`createRaw ${name}: ${res.status}`);
      return (await res.json()).id;
    },
    /** How many files and folders of this name does Drive have in this folder (by listing, after a wait)? */
    countIn: async (parentId, name) => {
      await sleep(1500);
      const res = await raw("GET", "/files", {
        query: {
          spaces: "appDataFolder",
          q: `${quote(parentId)} in parents and name = ${quote(name)} and trashed = false`,
          fields: "files(id,name)",
        },
      });
      return (await res.json()).files.filter((f) => f.name === name).length;
    },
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
        // The provider may be signed out (a check that tests that), or its folder unknown to it:
        // delete the folder by name with the independent session instead, so that no test
        // leaves a folder behind in the user's Drive
        try {
          const id = await pollFor(async () => childNamed(await rootId(), baseFolder), {
            timeoutMs: 3000,
          });
          if (id) await raw("DELETE", `/files/${id}`);
        } catch (fallback) {
          console.warn(`[live] could not remove ${baseFolder}:`, error.message, fallback.message);
        }
      }
    },
  };
}

describe.skipIf(!TOKEN_FILE)("Google Drive (live)", () => {
  describeProviderContract("the real Google Drive", liveHarness, {
    describe,
    it: (name, fn) => it(name, fn, 180_000),
    beforeEach: (fn) => beforeEach(fn, 180_000),
    afterEach: (fn) => afterEach(fn, 180_000),
  });
});

// What only the real service can show: Drive's own behaviour with the provider's
// decisions (orphans, duplicates, chunks), beyond the common contract
describe.skipIf(!TOKEN_FILE)("Google Drive (live): beyond the contract", () => {
  const NB = "/NoteBerg/notebooks/nb1";

  it("removes a folder with one request, and Drive takes its contents along a moment later", async () => {
    const h = await liveHarness();
    try {
      await h.seedFolder(`${NB}/notes`);
      await h.seedFolder(`${NB}/notes/a_media`);
      await h.provider.write(`${NB}/notes/a.json`, "a");
      await h.provider.write(`${NB}/notes/a_media/m.bin`, new Blob([new Uint8Array(100)]));
      const ids = [
        await h.idOf(`${NB}/notes`),
        await h.idOf(`${NB}/notes/a_media`),
        await h.idOf(`${NB}/notes/a.json`),
        await h.idOf(`${NB}/notes/a_media/m.bin`),
      ];
      expect(ids.every(Boolean)).toBe(true);

      await h.provider.remove(`${NB}/notes`);

      // Drive deletes the contents by itself, not at once (seen: gone within a second or two)
      for (const id of ids) {
        const gone = await pollFor(async () => !(await h.idExists(id)), {
          timeoutMs: 60_000,
          stepMs: 1000,
        });
        expect(gone, `${id} is still there a minute after its folder was deleted`).toBe(true);
      }
    } finally {
      await h.dispose();
    }
  }, 180_000);

  it("writes a large file in several chunks, and replaces it", async () => {
    const h = await liveHarness();
    try {
      const provider = h.makeProvider({ chunkSize: 1024, uploadChunkBytes: 262_144 });
      await h.seedFolder(`${NB}/notes`);
      const bytes = Uint8Array.from({ length: 600_000 }, (_, i) => (i * 7 + 3) % 256);
      const etag = await provider.write(`${NB}/notes/big.bin`, new Blob([bytes]));
      const stored = await h.storedBytes(`${NB}/notes/big.bin`);
      expect(Array.from(stored)).toEqual(Array.from(bytes));
      expect(await provider.etagOf(`${NB}/notes/big.bin`)).toBe(etag);

      const second = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 11 + 5) % 256);
      await provider.write(`${NB}/notes/big.bin`, new Blob([second]));
      expect(Array.from(await h.storedBytes(`${NB}/notes/big.bin`))).toEqual(Array.from(second));
    } finally {
      await h.dispose();
    }
  }, 240_000);

  it("settles two files of one name that another device created at the same moment: the oldest stays", async () => {
    const h = await liveHarness();
    try {
      await h.seedFolder(`${NB}/notes`);
      const folder = await h.idOf(`${NB}/notes`);
      await h.createRaw({ name: "x.json", parentId: folder, content: "first" });
      await sleep(1100); // creation times are to the millisecond, but do not leave it to luck
      await h.createRaw({ name: "x.json", parentId: folder, content: "second" });
      expect(await h.countIn(folder, "x.json")).toBe(2);

      const read = await h.makeProvider().read(`${NB}/notes/x.json`);
      expect(read.content).toBe("first");
      expect(await h.countIn(folder, "x.json")).toBe(1);
    } finally {
      await h.dispose();
    }
  }, 240_000);

  it("settles two folders of one name: the contents of both are in the one that stays", async () => {
    const h = await liveHarness();
    try {
      await h.seedFolder(`${NB}`);
      const parent = await h.idOf(`${NB}`);
      const first = await h.createRaw({ name: "notes", parentId: parent, folder: true });
      await h.createRaw({ name: "a.json", parentId: first, content: "in the first" });
      await sleep(1100);
      const second = await h.createRaw({ name: "notes", parentId: parent, folder: true });
      await h.createRaw({ name: "b.json", parentId: second, content: "in the second" });

      const tree = await h.makeProvider().listTree("/NoteBerg");
      expect(tree.map((i) => i.path).sort()).toEqual([`${NB}/notes/a.json`, `${NB}/notes/b.json`]);
      expect(await h.countIn(parent, "notes")).toBe(1);
      expect(await h.idExists(second)).toBe(false);
    } finally {
      await h.dispose();
    }
  }, 240_000);
});

// ─── what the real service answered, for comparing with the mock ─────────────
describe.skipIf(!TOKEN_FILE || !RECORD_FILE)("Google Drive (live): recordings", () => {
  const recordings = {};
  afterAll(() => writeFileSync(RECORD_FILE, JSON.stringify(recordings, null, 2)));

  it("records the answers the mock had to assume", async () => {
    const session = createGoogleLiveSession(TOKEN_FILE);
    const token = await session.tokenStore.getAccessToken();
    const auth = { Authorization: `Bearer ${token}` };
    const keep = ["content-type", "retry-after", "location", "range", "www-authenticate"];
    const call = async (name, method, url, { headers = {}, body, authHeader = true } = {}) => {
      const res = await session.http(url, {
        method,
        headers: { ...(authHeader ? auth : {}), ...headers },
        body,
      });
      const text = await res.text();
      let payload = null;
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text.slice(0, 300);
      }
      recordings[name] = {
        status: res.status,
        headers: Object.fromEntries([...res.headers.entries()].filter(([k]) => keep.includes(k))),
        body: payload,
      };
      return { res, payload };
    };
    const json = { "Content-Type": "application/json" };
    const multipart = (meta, content) => ({
      headers: { "Content-Type": "multipart/related; boundary=nbrec" },
      body: `--nbrec\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--nbrec\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--nbrec--`,
    });
    const FIELDS = "id,name,mimeType,md5Checksum,version,modifiedTime,createdTime,size,parents";
    const list = (q, extra = {}) =>
      `${API}/files?${new URLSearchParams({ spaces: "appDataFolder", q, fields: `files(${FIELDS})`, ...extra })}`;
    const upload = (query) => `${UPLOAD}/files?${new URLSearchParams(query)}`;

    // The app data folder and the account
    const root = (
      await call(
        "appDataFolder",
        "GET",
        `${API}/files/appDataFolder?fields=id,name,mimeType,parents`,
      )
    ).payload;
    await call("aboutUser", "GET", `${API}/about?fields=user`);
    await call("aboutWithoutFields", "GET", `${API}/about`);
    await call("aboutStorageQuota", "GET", `${API}/about?fields=storageQuota`);

    // A throwaway folder
    const base = (
      await call("createFolder", "POST", `${API}/files?fields=${FIELDS}`, {
        headers: json,
        body: JSON.stringify({
          name: `_rec-${Date.now()}`,
          mimeType: FOLDER,
          parents: ["appDataFolder"],
        }),
      })
    ).payload;
    try {
      // Duplicate names, names in a query
      const a = (
        await call(
          "createFile",
          "POST",
          upload({ uploadType: "multipart", fields: FIELDS }),
          multipart({ name: "Notes.JSON", parents: [base.id] }, "one"),
        )
      ).payload;
      await call(
        "createSameName",
        "POST",
        upload({ uploadType: "multipart", fields: FIELDS }),
        multipart({ name: "Notes.JSON", parents: [base.id] }, "two"),
      );
      await pollFor(
        async () =>
          (
            (
              await (
                await session.http(list(`${quote(base.id)} in parents`), { headers: auth })
              ).json()
            ).files ?? []
          ).length >= 2,
        { timeoutMs: 20_000, stepMs: 500 },
      );
      await call(
        "queryNameExact",
        "GET",
        list(`${quote(base.id)} in parents and name = 'Notes.JSON'`),
      );
      await call(
        "queryNameOtherCase",
        "GET",
        list(`${quote(base.id)} in parents and name = 'notes.json'`),
      );
      await call(
        "queryNameContains",
        "GET",
        list(`${quote(base.id)} in parents and name contains 'otes'`),
      );
      await call(
        "queryEscapedQuote",
        "GET",
        list(`${quote(base.id)} in parents and name = 'it\\'s.json'`),
      );
      await call(
        "queryMalformed",
        "GET",
        list(`${quote(base.id)} in parents and name = 'it's.json'`),
      );
      await call("queryUnsupported", "GET", list("fullText contains 'x'"));

      // Listing without the space, and below a folder that does not exist
      await call(
        "listWithoutSpaces",
        "GET",
        `${API}/files?${new URLSearchParams({ q: `${quote(base.id)} in parents`, fields: `files(${FIELDS})` })}`,
      );
      await call("listUnknownParent", "GET", list(`'no-such-folder-id' in parents`));
      await call(
        "listOrderByName",
        "GET",
        list(`${quote(base.id)} in parents`, { orderBy: "name desc" }),
      );
      await call(
        "listEmptyFields",
        "GET",
        `${API}/files?${new URLSearchParams({ spaces: "appDataFolder", q: `${quote(base.id)} in parents`, fields: "" })}`,
      );
      await call(
        "listBadField",
        "GET",
        `${API}/files?${new URLSearchParams({ spaces: "appDataFolder", q: `${quote(base.id)} in parents`, fields: "files(id,etag)" })}`,
      );
      await call("getDefaultFields", "GET", `${API}/files/${a.id}`);
      await call("getEmptyFields", "GET", `${API}/files/${a.id}?fields=`);
      await call("getMissing", "GET", `${API}/files/no-such-file-id?fields=id`);
      await call("listPageSize1", "GET", list(`${quote(base.id)} in parents`, { pageSize: "1" }));
      await call(
        "listPageSizeTooBig",
        "GET",
        list(`${quote(base.id)} in parents`, { pageSize: "5000" }),
      );

      // Creating without a parent, a bad parent, an own ID
      await call(
        "createWithoutParent",
        "POST",
        upload({ uploadType: "multipart", fields: "id,parents" }),
        multipart({ name: "orphan.txt" }, "x"),
      );
      await call(
        "createUnknownParent",
        "POST",
        upload({ uploadType: "multipart", fields: "id,parents" }),
        multipart({ name: "x.txt", parents: ["no-such-folder-id"] }, "x"),
      );
      await call(
        "createParentIsFile",
        "POST",
        upload({ uploadType: "multipart", fields: "id,parents" }),
        multipart({ name: "x.txt", parents: [a.id] }, "x"),
      );
      const ids =
        (await call("generateIds", "GET", `${API}/files/generateIds?count=2&space=appDataFolder`))
          .payload?.ids ?? [];
      await call(
        "createOwnId",
        "POST",
        upload({ uploadType: "multipart", fields: FIELDS }),
        multipart({ id: ids[0], name: "ours.txt", parents: [base.id] }, "x"),
      );
      await call(
        "createOwnIdAgain",
        "POST",
        upload({ uploadType: "multipart", fields: FIELDS }),
        multipart({ id: ids[0], name: "ours.txt", parents: [base.id] }, "x"),
      );
      await call(
        "createInventedId",
        "POST",
        upload({ uploadType: "multipart", fields: FIELDS }),
        multipart(
          { id: "1invented-id-not-from-generateIds", name: "inv.txt", parents: [base.id] },
          "x",
        ),
      );

      // Writes: If-Match, identical bytes, rename, modifiedTime
      await call(
        "updateWrongIfMatch",
        "PATCH",
        `${UPLOAD}/files/${a.id}?${new URLSearchParams({ uploadType: "media", fields: FIELDS })}`,
        { headers: { "If-Match": '"bogus"' }, body: "three" },
      );
      await call(
        "updateIdenticalBytes",
        "PATCH",
        `${UPLOAD}/files/${a.id}?${new URLSearchParams({ uploadType: "media", fields: FIELDS })}`,
        { body: "three" },
      );
      await sleep(1100);
      await call("renameOnly", "PATCH", `${API}/files/${a.id}?fields=${FIELDS}`, {
        headers: json,
        body: JSON.stringify({ name: "Renamed.JSON" }),
      });
      await call(
        "createWithModifiedTime",
        "POST",
        upload({ uploadType: "multipart", fields: FIELDS }),
        multipart(
          { name: "old.txt", parents: [base.id], modifiedTime: "2020-02-03T04:05:06.789Z" },
          "x",
        ),
      );
      await call("uploadWithoutType", "POST", `${UPLOAD}/files`, { body: "x" });

      // Downloads
      await call("downloadFile", "GET", `${API}/files/${a.id}?alt=media`);
      await call("downloadRange", "GET", `${API}/files/${a.id}?alt=media`, {
        headers: { Range: "bytes=1-2" },
      });
      await call("downloadFolder", "GET", `${API}/files/${base.id}?alt=media`);

      // Resumable upload: status, order, chunk sizes
      const total = 262_144 * 2 + 10;
      const start = await call(
        "resumableStart",
        "POST",
        upload({ uploadType: "resumable", fields: FIELDS }),
        {
          headers: {
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Length": String(total),
          },
          body: JSON.stringify({ name: "big.bin", parents: [base.id] }),
        },
      );
      const location = start.res.headers.get("location");
      if (location) {
        const put = (range, bytes) =>
          session.http(location, {
            method: "PUT",
            headers: { "Content-Range": range },
            body: bytes,
          });
        const record = async (name, res) => {
          recordings[name] = {
            status: res.status,
            headers: { range: res.headers.get("range") },
            body: (await res.text()).slice(0, 300),
          };
        };
        await record("resumableStatusEmpty", await put(`bytes */${total}`, undefined));
        await record(
          "resumableSkipsAhead",
          await put(`bytes 262144-524287/${total}`, new Uint8Array(262_144)),
        );
        await record(
          "resumableChunk1",
          await put(`bytes 0-262143/${total}`, new Uint8Array(262_144)),
        );
        await record("resumableStatusAfter1", await put(`bytes */${total}`, undefined));
        await record(
          "resumableChunk2",
          await put(`bytes 262144-524287/${total}`, new Uint8Array(262_144)),
        );
        await record(
          "resumableFinal",
          await put(`bytes 524288-${total - 1}/${total}`, new Uint8Array(10)),
        );
        await record("resumableAfterDone", await put(`bytes */${total}`, undefined));
      }

      // A chunk that is too small ruined the first session in an earlier recording: a session of its own
      const total2 = 262_144 * 2 + 10;
      const second = await call(
        "resumableStart2",
        "POST",
        upload({ uploadType: "resumable", fields: "id" }),
        {
          headers: {
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Length": String(total2),
          },
          body: JSON.stringify({ name: "big2.bin", parents: [base.id] }),
        },
      );
      const location2 = second.res.headers.get("location");
      if (location2) {
        const put2 = (range, bytes) =>
          session.http(location2, {
            method: "PUT",
            headers: { "Content-Range": range },
            body: bytes,
          });
        const rec2 = async (name, res) => {
          recordings[name] = {
            status: res.status,
            headers: { range: res.headers.get("range") },
            body: (await res.text()).slice(0, 300),
          };
        };
        await rec2(
          "resumableOddChunk",
          await put2(`bytes 0-99999/${total2}`, new Uint8Array(100_000)),
        );
        await rec2(
          "resumableGoodAfterOdd",
          await put2(`bytes 0-262143/${total2}`, new Uint8Array(262_144)),
        );
        await rec2("resumableStatusAfterOdd", await put2(`bytes */${total2}`, undefined));
      }

      // The token endpoint and an Origin header (the Tauri plugin sends one)
      const withOrigin = await session.http("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Origin: "http://tauri.localhost",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: session.client.clientId,
          client_secret: session.client.clientSecret,
          refresh_token: "not-a-token",
        }).toString(),
      });
      recordings.tokenWithOriginBadToken = {
        status: withOrigin.status,
        body: await withOrigin.json().catch(() => null),
      };
      await call("badToken", "GET", `${API}/about?fields=user`, {
        headers: { Authorization: "Bearer not-a-token" },
        authHeader: false,
      });

      // How long the listing takes to show a new file, and to forget a deleted one
      const lagFile = (
        await call(
          "lagCreate",
          "POST",
          upload({ uploadType: "multipart", fields: "id,name" }),
          multipart({ name: "lag.txt", parents: [base.id] }, "x"),
        )
      ).payload;
      const listed = async () =>
        (
          (
            await (
              await session.http(list(`${quote(base.id)} in parents and name = 'lag.txt'`), {
                headers: auth,
              })
            ).json()
          ).files ?? []
        ).length;
      let appeared = null;
      const t0 = Date.now();
      for (let i = 0; i < 120 && appeared === null; i++) {
        if ((await listed()) > 0) appeared = Date.now() - t0;
        else await sleep(250);
      }
      recordings.listingShowsNewFileAfterMs = appeared;
      await call("lagDelete", "DELETE", `${API}/files/${lagFile.id}`);
      let vanished = null;
      const t1 = Date.now();
      for (let i = 0; i < 120 && vanished === null; i++) {
        if ((await listed()) === 0) vanished = Date.now() - t1;
        else await sleep(250);
      }
      recordings.listingForgetsDeletedFileAfterMs = vanished;

      // Deleting a folder takes its children along
      const child = (
        await call(
          "childCreate",
          "POST",
          upload({ uploadType: "multipart", fields: "id" }),
          multipart({ name: "child.txt", parents: [base.id] }, "x"),
        )
      ).payload;
      await sleep(1500);
      await call("deleteFolder", "DELETE", `${API}/files/${base.id}`);
      await call(
        "childAfterFolderDelete",
        "GET",
        `${API}/files/${child.id}?fields=id,trashed,parents,name`,
      );
      await sleep(1500);
      await call(
        "wholeSpaceAfterFolderDelete",
        "GET",
        list("trashed = false", { fields: "files(id,name,parents)" }),
      );
      await call("listChildrenOfDeletedFolder", "GET", list(`${quote(base.id)} in parents`));
      await call("deleteFolderAgain", "DELETE", `${API}/files/${base.id}`);
      await call("deleteOrphan", "DELETE", `${API}/files/${child.id}`);
      await call("orphanAfterItsOwnDelete", "GET", `${API}/files/${child.id}?fields=id`);

      // Trashing a folder instead: what happens to the contents?
      const folder2 = (
        await call("trashFolderCreate", "POST", `${API}/files?fields=id`, {
          headers: json,
          body: JSON.stringify({
            name: "_rec-trash",
            mimeType: FOLDER,
            parents: ["appDataFolder"],
          }),
        })
      ).payload;
      const child2 = (
        await call(
          "trashChildCreate",
          "POST",
          upload({ uploadType: "multipart", fields: "id" }),
          multipart({ name: "c.txt", parents: [folder2.id] }, "x"),
        )
      ).payload;
      await call("trashFolder", "PATCH", `${API}/files/${folder2.id}?fields=id,trashed`, {
        headers: json,
        body: JSON.stringify({ trashed: true }),
      });
      await call(
        "childAfterTrashingFolder",
        "GET",
        `${API}/files/${child2.id}?fields=id,trashed,explicitlyTrashed,parents`,
      );
      await sleep(1500);
      await call(
        "listNotTrashedAfterTrashingFolder",
        "GET",
        list(`${quote(folder2.id)} in parents and trashed = false`),
      );
      await call("deleteTrashedFolder", "DELETE", `${API}/files/${folder2.id}`);
      await call("deleteChildOfTrashed", "DELETE", `${API}/files/${child2.id}`);
      expect(root.id).toBeTruthy();
    } finally {
      await session
        .http(`${API}/files/${base.id}`, { method: "DELETE", headers: auth })
        .catch(() => {});
    }
  }, 600_000);
});
