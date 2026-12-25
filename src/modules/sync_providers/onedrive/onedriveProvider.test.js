/**
 * What is specific to OneDrive (the shared contract is in
 * onedriveProvider.contract.test.js): signing in again after a 401, throttling,
 * the guard that keeps a write from creating a folder, how the app's paths map
 * onto the app folder, and upload sessions.
 */
import { fetch } from "@tauri-apps/plugin-http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockGraphServer, wireGraphServer } from "../../__fixtures__/mockGraphServer.js";
import { createMemoryKeystore } from "../__contract__/memoryKeystore.js";
import { createMicrosoftAuth } from "../oauth/microsoftAuth.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createTokenStore } from "../oauth/tokenStore.js";
import { noOriginFetch } from "./http.js";
import { createOneDriveProvider } from "./onedriveProvider.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const NB = "/NoteBerg/notebooks/nb1";
const KIB320 = 327_680;

async function setup(options = {}) {
  vi.clearAllMocks();
  const clock = { t: Date.UTC(2026, 10, 23, 12, 0, 0) };
  const now = () => clock.t;
  const server = new MockGraphServer({ now });
  wireGraphServer(fetch, server);
  const http = noOriginFetch(fetch);
  const keystore = createMemoryKeystore();
  let auth;
  const tokenStore = createTokenStore({
    storageKey: "onedrive",
    secrets: createChunkedSecrets(keystore),
    refreshTokens: (token) => auth.refreshTokens(token),
    now,
  });
  auth = createMicrosoftAuth({ http, store: tokenStore });
  const tokens = server.issueTokens();
  await tokenStore.setSession({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresInSeconds: 3599,
    account: { id: "a", name: "T", email: "t@example.com" },
  });
  const sleep = vi.fn(async () => {});
  const provider = createOneDriveProvider({
    http,
    tokenStore,
    now,
    sleep,
    retryDelayMs: 0,
    ...options,
  });
  const graphRequests = () => server.requests.filter((r) => r.host === "graph.microsoft.com");
  const tokenRequests = () => server.requests.filter((r) => r.host === "login.microsoftonline.com");
  return { server, clock, provider, sleep, tokenStore, graphRequests, tokenRequests };
}

beforeEach(() => vi.clearAllMocks());

describe("what OneDrive declares", () => {
  it("has strong etags and conditional writes, retries itself, and cannot share or live-sync", async () => {
    const { provider } = await setup();
    expect(provider.id).toBe("onedrive");
    expect(provider.capabilities).toEqual({
      sharing: false,
      liveSync: false,
      conditionalWrite: true,
      strongEtag: true,
      mtimeControl: false,
      deltaListing: false,
      resumableUpload: false,
      retriesTransient: true,
    });
  });

  it("reports the signed-in account as getUserId, and null after sign-out", async () => {
    const { provider, tokenStore } = await setup();
    expect(await provider.getUserId()).toBe("a");
    await tokenStore.signOut();
    expect(await provider.getUserId()).toBeNull();
  });
});

describe("the app's paths on OneDrive", () => {
  it("keeps /NoteBerg/... inside the app folder, without a second NoteBerg level", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    await provider.write(`${NB}/_notebook.json`, "{}");
    expect(server.nodes.has("notebooks/nb1/_notebook.json")).toBe(true);
    expect([...server.nodes.keys()].some((k) => k.startsWith("noteberg"))).toBe(false);
  });

  it("can write directly into the app folder (a path whose parent is /NoteBerg)", async () => {
    const { provider, server } = await setup();
    await provider.write("/NoteBerg/_keycheck.json", "{}");
    expect(server.nodes.has("_keycheck.json")).toBe(true);
  });

  it("refuses a path outside /NoteBerg, and one that climbs out of it", async () => {
    const { provider } = await setup();
    await expect(provider.write("/etc/passwd", "x")).rejects.toThrow(/outside/i);
    await expect(provider.read("/NoteBerg/../x")).rejects.toThrow(/outside|invalid/i);
  });

  it("treats paths that differ only in case as one file, as OneDrive does", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    const first = await provider.write(`${NB}/notes/Alpha.json`, "1");
    const second = await provider.write(`${NB}/notes/ALPHA.json`, "2");
    expect(second).not.toBe(first);
    expect((await provider.list(`${NB}/notes`)).length).toBe(1);
  });

  it("sends a requireAbsent write as conflictBehavior=fail, and an If-Match with the etag in quotes", async () => {
    const { provider, server, graphRequests } = await setup();
    server.seedFolder(`${NB}/notes`);
    await provider.write(`${NB}/notes/a.json`, "1", { requireAbsent: true });
    const etag = await provider.etagOf(`${NB}/notes/a.json`);
    await provider.write(`${NB}/notes/a.json`, "2", { ifMatch: etag });
    const puts = graphRequests().filter((r) => r.method === "PUT");
    expect(puts[0].url).toContain("@microsoft.graph.conflictBehavior=fail");
    expect(puts[1].headers["if-match"]).toBe(`"${etag}"`);
  });
});

describe("signing in again", () => {
  it("renews the access token before it expires, so no request is sent with a dead one", async () => {
    const { provider, server, clock, tokenRequests, graphRequests } = await setup();
    server.seedFolder(`${NB}/notes`);
    clock.t += 3599 * 1000;
    await provider.write(`${NB}/notes/a.json`, "x");
    expect(tokenRequests().length).toBe(1);
    expect(graphRequests().every((r) => r.headers.authorization !== undefined)).toBe(true);
    expect(server.requests.findIndex((r) => r.host === "login.microsoftonline.com")).toBe(0);
  });

  it("refreshes once and repeats the request when OneDrive answers 401", async () => {
    const { provider, server, tokenRequests } = await setup();
    server.seedFolder(`${NB}/notes`);
    server.seed(`${NB}/notes/a.json`, "hello");
    server.revokeAccessTokens();
    expect((await provider.read(`${NB}/notes/a.json`)).content).toBe("hello");
    expect(tokenRequests().length).toBe(1);
    // The new token is in use from now on: no second refresh
    await provider.read(`${NB}/notes/a.json`);
    expect(tokenRequests().length).toBe(1);
  });

  it("says a new sign-in is needed when the refresh token is no longer valid, and does not retry", async () => {
    const { provider, clock, tokenStore, tokenRequests } = await setup();
    clock.t += 91 * 24 * 3600 * 1000;
    await expect(provider.list(NB)).rejects.toMatchObject({ code: "reauth_required" });
    expect(tokenRequests().length).toBe(1);
    expect(await provider.isAuthenticated()).toBe(false);
    expect(await tokenStore.needsReauth()).toBe(true);
  });
});

describe("throttling and server errors", () => {
  it("waits as long as Retry-After says before it tries again", async () => {
    const { provider, server, sleep } = await setup();
    server.seedFolder(`${NB}/notes`);
    server.failNext({ method: "PUT", status: 429, retryAfter: 2 });
    await provider.write(`${NB}/notes/a.json`, "x");
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(server.has(`${NB}/notes/a.json`)).toBe(true);
  });

  it("backs off with jitter when there is no Retry-After, and the wait grows", async () => {
    const { provider, server, sleep } = await setup({ retryDelayMs: 100 });
    server.seedFolder(`${NB}/notes`);
    server.failNext({ method: "PUT", status: 503 });
    server.failNext({ method: "PUT", status: 503 });
    await provider.write(`${NB}/notes/a.json`, "x");
    const waits = sleep.mock.calls.map((c) => c[0]);
    expect(waits[0]).toBeGreaterThanOrEqual(75);
    expect(waits[0]).toBeLessThanOrEqual(125);
    expect(waits[1]).toBeGreaterThanOrEqual(150);
    expect(waits[1]).toBeLessThanOrEqual(250);
    expect(waits[1]).toBeGreaterThan(waits[0]);

    sleep.mockClear();
    const det = await setup({ retryDelayMs: 100, random: () => 0 });
    det.server.seedFolder(`${NB}/notes`);
    det.server.failNext({ method: "PUT", status: 503 });
    det.server.failNext({ method: "PUT", status: 503 });
    await det.provider.write(`${NB}/notes/b.json`, "x");
    expect(det.sleep.mock.calls.map((c) => c[0])).toEqual([75, 150]);
  });

  it("rejects immediately without sleeping when Retry-After exceeds the cap", async () => {
    const { provider, server, sleep } = await setup({ maxRetryAfterMs: 60_000 });
    server.seedFolder(`${NB}/notes`);
    server.failNext({ method: "PUT", status: 429, retryAfter: 3600 });
    await expect(provider.write(`${NB}/notes/a.json`, "x")).rejects.toMatchObject({ status: 429 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("gives up after the configured number of retries, with the last status", async () => {
    const { provider, server } = await setup({ maxRetries: 2 });
    server.seedFolder(`${NB}/notes`);
    server.failEvery({ method: "PUT", status: 503 });
    await expect(provider.write(`${NB}/notes/a.json`, "x")).rejects.toMatchObject({ status: 503 });
    expect(server.requests.filter((r) => r.method === "PUT").length).toBe(3);
  });

  it("does not retry an answer that will not change (404, 412)", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    server.seed(`${NB}/notes/a.json`, "1");
    await expect(
      provider.write(`${NB}/notes/a.json`, "2", { ifMatch: "bogus" }),
    ).rejects.toMatchObject({ status: 412 });
    expect(server.requests.filter((r) => r.method === "PUT").length).toBe(1);
  });
});

describe("a write does not create a folder (the engine does, and an upload for a purged notebook must fail)", () => {
  it("answers 409 without sending the write when the folder is not there", async () => {
    const { provider, server } = await setup();
    await expect(provider.write(`${NB}/notes/a.json`, "x")).rejects.toMatchObject({ status: 409 });
    expect(server.requests.some((r) => r.method === "PUT")).toBe(false);
    expect(server.has(NB)).toBe(false);
  });

  it("asks about a folder once, not before every write", async () => {
    const { provider, server, graphRequests } = await setup();
    server.seedFolder(`${NB}/notes`);
    for (let i = 0; i < 5; i++) await provider.write(`${NB}/notes/n${i}.json`, "x");
    const lookups = graphRequests().filter((r) => r.method === "GET" && r.path.endsWith("/notes:"));
    expect(lookups.length).toBe(1);
  });

  it("asks again after a while, so a folder another device deleted is noticed", async () => {
    const { provider, server, clock } = await setup({ folderTtlMs: 30_000 });
    server.seedFolder(`${NB}/notes`);
    await provider.write(`${NB}/notes/a.json`, "x");
    server._remove("notebooks/nb1"); // another device purges the notebook
    clock.t += 31_000;
    await expect(provider.write(`${NB}/notes/b.json`, "x")).rejects.toMatchObject({ status: 409 });
  });

  it("forgets a folder it removed itself, at once", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    await provider.write(`${NB}/notes/a.json`, "x");
    await provider.remove(NB);
    await expect(provider.write(`${NB}/notes/b.json`, "x")).rejects.toMatchObject({ status: 409 });
    expect(server.has(NB)).toBe(false);
  });

  it("creates a folder with mkdir, below an existing one only", async () => {
    const { provider, server, graphRequests } = await setup();
    await provider.mkdir("/NoteBerg/notebooks");
    await provider.mkdir(NB);
    expect(server.has(NB)).toBe(true);
    const posts = graphRequests().filter(
      (r) => r.method === "POST" && r.path.endsWith("/children"),
    );
    expect(posts.length).toBeGreaterThan(0);
    for (const post of posts) {
      expect(JSON.parse(post.body)["@microsoft.graph.conflictBehavior"]).toBe("fail");
    }
    await expect(provider.mkdir("/NoteBerg/notebooks/zz/notes")).rejects.toMatchObject({
      status: 409,
    });
  });

  it("treats the app folder itself as always there", async () => {
    const { provider } = await setup();
    await expect(provider.mkdir("/NoteBerg")).resolves.toBe(true);
    await expect(provider.mkdir("/")).resolves.toBe(true);
  });
});

describe("reading", () => {
  it("looks at the metadata first and downloads from the link in it, without a login header", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    server.seed(`${NB}/notes/a.json`, "hello");
    server.requests.length = 0;
    const read = await provider.read(`${NB}/notes/a.json`);
    expect(read.content).toBe("hello");
    expect(server.requests.map((r) => r.host)).toEqual(["graph.microsoft.com", "download.example"]);
    expect(server.requests[1].headers.authorization).toBeUndefined();
    expect(server.requests[1].headers.origin).toBeUndefined();
  });

  it("gives the etag the metadata had BEFORE the download, never a newer one (so a change in between is seen next time)", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    server.seed(`${NB}/notes/a.json`, "v1");
    const before = await provider.etagOf(`${NB}/notes/a.json`);
    const original = server._download.bind(server);
    server._download = (u) => {
      server.seed(`${NB}/notes/a.json`, "v2"); // the file changes between metadata and download
      return original(u);
    };
    const read = await provider.read(`${NB}/notes/a.json`);
    expect(read.etag).toBe(before);
    expect(await provider.etagOf(`${NB}/notes/a.json`)).not.toBe(before);
  });

  it("returns null content and releases budget when download 404s after metadata GET", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    server.seed(`${NB}/notes/a.json`, "v1");
    server._download = () => new Response("Not found", { status: 404 });
    const release = vi.fn();
    const reserve = vi.fn(async () => release);
    const read = await provider.read(`${NB}/notes/a.json`, { binary: true, reserve });
    expect(read).toEqual({ content: null, etag: null });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("large files (upload sessions)", () => {
  it("sends chunks in order with their ranges, and no login header to the upload address", async () => {
    const { provider, server } = await setup({ chunkSize: 1000, uploadChunkBytes: KIB320 });
    server.seedFolder(`${NB}/notes`);
    const total = KIB320 * 2 + 500;
    const bytes = Uint8Array.from({ length: total }, (_, i) => (i * 7 + 3) % 256);
    const etag = await provider.write(`${NB}/notes/big.bin`, new Blob([bytes]));
    const chunks = server.requests.filter((r) => r.host === "upload.example");
    expect(chunks.map((r) => r.headers["content-range"])).toEqual([
      `bytes 0-${KIB320 - 1}/${total}`,
      `bytes ${KIB320}-${KIB320 * 2 - 1}/${total}`,
      `bytes ${KIB320 * 2}-${total - 1}/${total}`,
    ]);
    expect(chunks.every((r) => r.headers.authorization === undefined)).toBe(true);
    expect(chunks.every((r) => r.headers.origin === undefined)).toBe(true);
    expect(Array.from(server.bytesOf(`${NB}/notes/big.bin`))).toEqual(Array.from(bytes));
    expect(await provider.etagOf(`${NB}/notes/big.bin`)).toBe(etag);
  });

  it("rounds a chunk size that is not a multiple of 320 KiB down to one that is", async () => {
    const { provider, server } = await setup({ chunkSize: 1000, uploadChunkBytes: KIB320 + 1000 });
    server.seedFolder(`${NB}/notes`);
    const total = KIB320 * 2 + 10;
    await provider.write(`${NB}/notes/big.bin`, new Blob([new Uint8Array(total)]));
    const ranges = server.requests
      .filter((r) => r.host === "upload.example")
      .map((r) => r.headers["content-range"]);
    expect(ranges[0]).toBe(`bytes 0-${KIB320 - 1}/${total}`);
  });

  it("uses a plain PUT for a small file", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    await provider.write(`${NB}/notes/small.json`, "{}");
    expect(server.requests.some((r) => r.host === "upload.example")).toBe(false);
  });

  it("enforces ifMatch and requireAbsent on upload sessions, and cleans up failed sessions", async () => {
    const { provider, server } = await setup({ chunkSize: 100, uploadChunkBytes: KIB320 });
    server.seedFolder(`${NB}/notes`);
    const path = `${NB}/notes/large.bin`;
    const v1 = new Blob([new Uint8Array(200).fill(1)]);
    const v2 = new Blob([new Uint8Array(200).fill(2)]);
    const v3 = new Blob([new Uint8Array(200).fill(3)]);

    const etag1 = await provider.write(path, v1, { requireAbsent: true });
    await expect(provider.write(path, v2, { requireAbsent: true })).rejects.toMatchObject({
      status: 412,
    });
    expect(Array.from(server.bytesOf(path))).toEqual(Array.from(new Uint8Array(200).fill(1)));

    const etag2 = await provider.write(path, v2, { ifMatch: etag1 });
    expect(etag2).not.toBe(etag1);
    await expect(provider.write(path, v3, { ifMatch: etag1 })).rejects.toMatchObject({
      status: 412,
    });
    expect(Array.from(server.bytesOf(path))).toEqual(Array.from(new Uint8Array(200).fill(2)));

    // Mid-upload failure cancels (DELETEs) the upload session
    server.failEvery({ method: "PUT", status: 503 });
    // Let createUploadSession succeed; fail on the chunk PUT via a custom fetch wrapper
    server.clearFaults();
    const realImpl = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, init) => {
      if (new URL(url).host === "upload.example" && (init?.method ?? "GET") === "PUT") {
        return new Response("down", { status: 500 });
      }
      return realImpl(url, init);
    });
    await expect(provider.write(`${NB}/notes/aborted.bin`, v3)).rejects.toMatchObject({
      status: 500,
    });
    expect(server.requests.some((r) => r.host === "upload.example" && r.method === "DELETE")).toBe(
      true,
    );
  });

  it("reports a 412 on an upload chunk as a conflict (the file changed mid-upload) and cancels the session", async () => {
    const { provider, server } = await setup({
      chunkSize: 100,
      uploadChunkBytes: KIB320,
      maxRetries: 0,
    });
    server.seedFolder(`${NB}/notes`);
    const realImpl = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, init) => {
      if (new URL(url).host === "upload.example" && (init?.method ?? "GET") === "PUT") {
        return new Response("changed", { status: 412 });
      }
      return realImpl(url, init);
    });
    await expect(
      provider.write(`${NB}/notes/raced.bin`, new Blob([new Uint8Array(200)])),
    ).rejects.toMatchObject({ status: 412, message: expect.stringMatching(/conflict/i) });
    expect(server.requests.some((r) => r.host === "upload.example" && r.method === "DELETE")).toBe(
      true,
    );
  });

  it("serializes concurrent upload sessions and does not let a failed session block the next", async () => {
    const { provider, server } = await setup({
      chunkSize: 100,
      uploadChunkBytes: KIB320,
      maxRetries: 0,
    });
    server.seedFolder(`${NB}/notes`);
    const total = KIB320 + 50;
    const events = [];
    const realImpl = fetch.getMockImplementation();
    let releaseFirstChunk;
    const firstChunkBlocked = new Promise((resolve) => {
      releaseFirstChunk = resolve;
    });
    let chunkCount = 0;
    fetch.mockImplementation(async (url, init) => {
      const u = new URL(url);
      if (u.host === "upload.example" && (init?.method ?? "GET") === "PUT") {
        chunkCount++;
        const seq = chunkCount;
        events.push(`put-start:${u.pathname}`);
        if (seq === 1) await firstChunkBlocked;
        events.push(`put-end:${u.pathname}`);
        if (seq === 1) return new Response("fail", { status: 500 });
      }
      return realImpl(url, init);
    });

    const p1 = provider.write(`${NB}/notes/first.bin`, new Blob([new Uint8Array(total).fill(1)]));
    const p2 = provider.write(`${NB}/notes/second.bin`, new Blob([new Uint8Array(total).fill(2)]));
    await vi.waitFor(() => expect(events.length).toBe(1));
    // While first upload session's chunk PUT is still in flight, second must not have started chunk PUT
    expect(events.filter((e) => e.startsWith("put-start:"))).toHaveLength(1);

    releaseFirstChunk();
    await expect(p1).rejects.toMatchObject({ status: 500 });
    await expect(p2).resolves.toEqual(expect.any(String));
    expect(server.has(`${NB}/notes/second.bin`)).toBe(true);
    expect(events[1]).toMatch(/^put-end:/);
    expect(events[2]).toMatch(/^put-start:/);
  });
});

describe("listing", () => {
  it("lists a large folder in pages and does not repeat or lose an entry", async () => {
    const { provider, server } = await setup();
    server.seedFolder(`${NB}/notes`);
    for (let i = 0; i < 25; i++) server.seed(`${NB}/notes/n${i}.json`, "x");
    server.setPageSize(7);
    const items = await provider.list(`${NB}/notes`);
    expect(items.length).toBe(25);
    expect(new Set(items.map((i) => i.path)).size).toBe(25);
  });

  it("asks for pages of the size it is told to (a number, or a function read at each call)", async () => {
    const { provider, server, graphRequests } = await setup({ listPageSize: 3 });
    server.seedFolder(`${NB}/notes`);
    for (let i = 0; i < 8; i++) server.seed(`${NB}/notes/n${i}.json`, "x");
    expect((await provider.list(`${NB}/notes`)).length).toBe(8);
    const tops = graphRequests()
      .filter((r) => r.url.includes("/children"))
      .map((r) => new URL(r.url).searchParams.get("$top"));
    expect(new Set(tops)).toEqual(new Set(["3"]));

    let size = 2;
    const dynamic = (await setup({ listPageSize: () => size })).provider;
    size = 5;
    await dynamic.list("/NoteBerg"); // reads the size when it asks, not when it is made
  });

  it("walks a tree of folders and finds every file", async () => {
    const { provider, server } = await setup();
    const files = [];
    for (let n = 0; n < 6; n++) {
      for (let m = 0; m < 3; m++) {
        const path = `/NoteBerg/notebooks/nb${n}/notes/n${m}_media/f.bin`;
        server.seed(path, "x");
        files.push(path);
      }
    }
    const tree = await provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path).sort()).toEqual(files.sort());
  });
});

describe("listing the whole tree through the change feed", () => {
  const seedTree = (server, notebooks = 4, notes = 5) => {
    const paths = [];
    for (let n = 0; n < notebooks; n++) {
      server.seed(`/NoteBerg/notebooks/nb${n}/_notebook.json`, "{}");
      paths.push(`/NoteBerg/notebooks/nb${n}/_notebook.json`);
      for (let m = 0; m < notes; m++) {
        const path = `/NoteBerg/notebooks/nb${n}/notes/n${m}.json`;
        server.seed(path, "{}");
        paths.push(path);
      }
    }
    return paths.sort();
  };
  const childrenRequests = (graphRequests) =>
    graphRequests().filter((r) => /\/children(\?|$)/.test(r.path) && r.method === "GET");

  it("lists the same files as walking the folders, with the same etags", async () => {
    const { provider, server } = await setup();
    const paths = seedTree(server);
    const viaFeed = await provider.listTree("/NoteBerg");

    server.setDeltaSupported(false);
    const walked = await provider.listTree("/NoteBerg");
    const byPath = (a, b) => a.path.localeCompare(b.path);
    expect(viaFeed.map((i) => i.path).sort()).toEqual(paths);
    expect([...viaFeed].sort(byPath)).toEqual([...walked].sort(byPath));
  });

  it("needs a request per page of changes, not one per folder", async () => {
    const { provider, server, graphRequests } = await setup();
    seedTree(server, 6, 8); // 54 files below 6 + 6 + 1 + 1 folders
    await provider.mkdir("/NoteBerg"); // the app folder exists from here on
    const before = graphRequests().length;
    await provider.listTree("/NoteBerg");
    const used = graphRequests().slice(before);
    expect(used.length).toBe(1);
    expect(used[0].path).toContain("/delta");
    expect(childrenRequests(graphRequests)).toHaveLength(0);
  });

  it("follows the pages of the feed", async () => {
    const { provider, server } = await setup();
    const paths = seedTree(server);
    server.setPageSize(7);
    const tree = await provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path).sort()).toEqual(paths);
  });

  it("sees a write at once, with its new etag, and not a deleted file", async () => {
    const { provider } = await setup();
    await provider.mkdir("/NoteBerg");
    await provider.mkdir("/NoteBerg/notebooks");
    await provider.mkdir(NB);
    const first = await provider.write(`${NB}/a.json`, "one");
    await provider.write(`${NB}/b.json`, "two");
    let tree = await provider.listTree("/NoteBerg");
    expect(tree.find((i) => i.path === `${NB}/a.json`).etag).toBe(first);
    const second = await provider.write(`${NB}/a.json`, "three");
    await provider.remove(`${NB}/b.json`);
    tree = await provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path)).toEqual([`${NB}/a.json`]);
    expect(tree[0].etag).toBe(second);
  });

  it("walks the folders instead when the service does not offer the feed", async () => {
    const { provider, server, graphRequests } = await setup();
    const paths = seedTree(server);
    server.setDeltaSupported(false);
    const tree = await provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path).sort()).toEqual(paths);
    expect(childrenRequests(graphRequests).length).toBeGreaterThan(1);
  });

  it("walks the folders instead when the feed breaks off in the middle", async () => {
    const { provider, server } = await setup();
    const paths = seedTree(server);
    server.setPageSize(10);
    server.breakDeltaAfterPages(1); // the second page fails
    const tree = await provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path).sort()).toEqual(paths);
  });

  it("gives nothing for a folder that is not there", async () => {
    const { provider, server } = await setup();
    seedTree(server);
    expect(await provider.listTree("/NoteBerg/nowhere")).toEqual([]);
  });

  it("lists only what is below the folder asked for", async () => {
    const { provider, server } = await setup();
    seedTree(server, 3, 2);
    const tree = await provider.listTree("/NoteBerg/notebooks/nb1");
    expect(tree.map((i) => i.path).sort()).toEqual([
      "/NoteBerg/notebooks/nb1/_notebook.json",
      "/NoteBerg/notebooks/nb1/notes/n0.json",
      "/NoteBerg/notebooks/nb1/notes/n1.json",
    ]);
  });

  it("stays inside the base folder when the app folder holds other things", async () => {
    const { provider, server } = await setup({ baseFolder: "sandbox-3" });
    server.seed("/NoteBerg/real-note.json", "mine");
    await provider.mkdir("/NoteBerg");
    await provider.mkdir("/NoteBerg/notebooks");
    await provider.mkdir(NB);
    await provider.write(`${NB}/_notebook.json`, "{}");
    const tree = await provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path)).toEqual([`${NB}/_notebook.json`]);
  });

  it("deduplicates items across delta pages and ignores deleted delta entries without falling back to folder walk", async () => {
    const { provider, server, graphRequests } = await setup();
    server.seed(`${NB}/notes/n1.json`, "{}");
    await provider.mkdir("/NoteBerg");
    const realImpl = fetch.getMockImplementation();
    const noteNode = server.nodes.get("notebooks/nb1/notes/n1.json");
    const nbNode = server.nodes.get("notebooks/nb1");
    const notesDirNode = server.nodes.get("notebooks/nb1/notes");
    const nbsDirNode = server.nodes.get("notebooks");
    const rootNode = server.nodes.get("");

    fetch.mockImplementation(async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/v1.0/me/drive/special/approot/delta") {
        const page = u.searchParams.get("page") || "1";
        if (page === "1") {
          return new Response(
            JSON.stringify({
              value: [
                server._item("", rootNode),
                server._item("notebooks", nbsDirNode),
                server._item("notebooks/nb1", nbNode),
                server._item("notebooks/nb1/notes", notesDirNode),
                server._item("notebooks/nb1/notes/n1.json", noteNode),
                { id: "deleted-item-id", name: "gone.json", deleted: { state: "deleted" } },
              ],
              "@odata.nextLink": `${u.origin}${u.pathname}?page=2`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        // Page 2 returns an updated version of the same item
        noteNode.version += 1;
        return new Response(
          JSON.stringify({
            value: [server._item("notebooks/nb1/notes/n1.json", noteNode)],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realImpl(url, init);
    });

    const before = graphRequests().length;
    const tree = await provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path)).toEqual([`${NB}/notes/n1.json`]);
    expect(tree[0].etag).toBe(`{${noteNode.id}},${noteNode.version}`);
    expect(childrenRequests(graphRequests).length).toBe(0);
    expect(
      graphRequests()
        .slice(before)
        .every((r) => r.path.endsWith("/delta")),
    ).toBe(true);
  });
});

describe("creating folders the listing already showed", () => {
  const FOLDERS = ["/NoteBerg", "/NoteBerg/notebooks", NB, `${NB}/notes`];

  it("asks OneDrive nothing, because the engine makes the same folders at the start of every sync", async () => {
    const { provider, server, graphRequests } = await setup();
    server.seed(`${NB}/notes/n1.json`, "{}");
    await provider.listTree("/NoteBerg");
    const before = graphRequests().length;
    for (const folder of FOLDERS) expect(await provider.mkdir(folder)).toBe(true);
    expect(graphRequests().length - before).toBe(0);
  });

  it("still creates a folder the listing did not show", async () => {
    const { provider, server, graphRequests } = await setup();
    server.seed(`${NB}/notes/n1.json`, "{}");
    await provider.listTree("/NoteBerg");
    const before = graphRequests().length;
    await provider.mkdir("/NoteBerg/quickNotes");
    expect(graphRequests().length - before).toBeGreaterThan(0);
    expect(server.has("/NoteBerg/quickNotes")).toBe(true);
  });

  it("asks again after the time the answer is trusted", async () => {
    const { provider, server, clock, graphRequests } = await setup();
    server.seed(`${NB}/notes/n1.json`, "{}");
    await provider.listTree("/NoteBerg");
    clock.t += 31_000;
    const before = graphRequests().length;
    await provider.mkdir(NB);
    expect(graphRequests().length - before).toBeGreaterThan(0);
  });

  it("a folder that is gone is made again once the listing no longer shows it", async () => {
    const { provider, server } = await setup();
    server.seed(`${NB}/notes/n1.json`, "{}");
    await provider.listTree("/NoteBerg");
    await provider.remove(NB);
    await provider.listTree("/NoteBerg");
    await provider.mkdir("/NoteBerg/notebooks");
    await provider.mkdir(NB);
    expect(server.has(NB)).toBe(true);
  });

  it("evicts remotely deleted folders from the folder guard as soon as listTree no longer sees them", async () => {
    const { provider, server } = await setup({ folderTtlMs: 30_000 });
    server.seed(`${NB}/notes/n1.json`, "{}");
    await provider.listTree("/NoteBerg");
    // Another device purges nb1 remotely, within the 30s TTL
    server._remove("notebooks/nb1");
    await provider.listTree("/NoteBerg");
    await expect(provider.write(`${NB}/notes/n2.json`, "x")).rejects.toMatchObject({
      status: 409,
    });
    expect(server.has(NB)).toBe(false);
  });

  it("caches folder ids across mkdir and listTree to avoid duplicate parent GETs", async () => {
    const { provider, server, graphRequests } = await setup();
    await provider.mkdir("/NoteBerg");
    const start = graphRequests().length;
    await provider.mkdir("/NoteBerg/notebooks");
    await provider.mkdir(NB);
    await provider.mkdir(`${NB}/notes`);
    const nestedReqs = graphRequests().slice(start);
    expect(nestedReqs.filter((r) => r.method === "GET")).toHaveLength(0);
    expect(nestedReqs.filter((r) => r.method === "POST")).toHaveLength(3);

    // mkdir below a folder discovered via listTree issues 0 GETs and 1 POST
    server.seed(`${NB}/notes/n1.json`, "{}");
    await provider.listTree("/NoteBerg");
    const afterTree = graphRequests().length;
    await provider.mkdir(`${NB}/notes/n1_media`);
    const postTreeReqs = graphRequests().slice(afterTree);
    expect(postTreeReqs.filter((r) => r.method === "GET")).toHaveLength(0);
    expect(postTreeReqs.filter((r) => r.method === "POST")).toHaveLength(1);

    // Uncached parent: fresh provider with already-seeded parent issues only 1 GET + 1 POST
    const fresh = await setup();
    fresh.server.seedFolder(`${NB}/notes`);
    const beforeUncached = fresh.graphRequests().length;
    await fresh.provider.mkdir(`${NB}/notes/sub`);
    const uncachedReqs = fresh.graphRequests().slice(beforeUncached);
    expect(uncachedReqs.filter((r) => r.method === "GET")).toHaveLength(1);
    expect(uncachedReqs.filter((r) => r.method === "POST")).toHaveLength(1);
  });
});

describe("a base folder (to run the contract on the real service without touching real notes)", () => {
  it("keeps everything below it, and the engine paths stay /NoteBerg/...", async () => {
    const { provider, server } = await setup({ baseFolder: "sandbox-1" });
    await provider.mkdir("/NoteBerg");
    await provider.mkdir("/NoteBerg/notebooks");
    await provider.mkdir(NB);
    await provider.write(`${NB}/_notebook.json`, "{}");
    expect(server.nodes.has("sandbox-1/notebooks/nb1/_notebook.json")).toBe(true);
    expect(server.nodes.has("notebooks")).toBe(false);
    const files = await provider.listTree("/NoteBerg");
    expect(files.map((f) => f.path)).toEqual([`${NB}/_notebook.json`]);
  });

  it("creates the base folder when the app folder is first used, and leaves the app folder's own contents alone", async () => {
    const { provider, server } = await setup({ baseFolder: "sandbox-2" });
    server.seed("/NoteBerg/real-note.json", "mine");
    await provider.mkdir("/NoteBerg");
    expect(server.has("/NoteBerg/sandbox-2")).toBe(true);
    expect(await provider.list("/NoteBerg")).toEqual([]);
    expect(server.files.get("/NoteBerg/real-note.json").content).toBe("mine");
  });

  it("still refuses a write below a folder that does not exist", async () => {
    const { provider } = await setup({ baseFolder: "sandbox-3" });
    await expect(provider.write(`${NB}/notes/a.json`, "x")).rejects.toMatchObject({ status: 409 });
  });

  it("can be removed in one go (the live test cleans up after itself)", async () => {
    const { provider, server } = await setup({ baseFolder: "sandbox-4" });
    await provider.mkdir("/NoteBerg");
    await provider.mkdir("/NoteBerg/notebooks");
    await provider.write("/NoteBerg/notebooks/x.json", "x");
    await provider.destroyBaseFolder();
    expect(server.has("/NoteBerg/sandbox-4")).toBe(false);
  });
});
