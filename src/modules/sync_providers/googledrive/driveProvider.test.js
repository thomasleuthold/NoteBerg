/**
 * What is particular to Google Drive, on top of the shared contract
 * (driveProvider.contract.test.js): duplicate names, a listing that lags, a create
 * whose answer is lost, chunked uploads, Google's own errors, the login.
 * The Drive mock stands in for Google; see mockDriveServer.js for what is known
 * of the real service and what is assumed.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CONTRACT, runCheck } from "../__contract__/providerContract.js";
import { createDriveHarness } from "./driveTestHarness.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const NB = "/NoteBerg/notebooks/nb1";
const note = (id) => `${NB}/notes/${id}.json`;
const md5 = (text) => createHash("md5").update(text).digest("hex");

async function setup(options) {
  const h = await createDriveHarness(options);
  await h.seedFolder(`${NB}/notes`);
  return h;
}

const listRequests = (h) =>
  h.server.requests.filter((r) => r.path === "/drive/v3/files" && r.method === "GET" && r.query.q);

describe("Drive provider: what it declares", () => {
  it("has strong etags (the md5 of the content), controls the modification time, resumes uploads, and cannot enforce a conditional write", async () => {
    const { provider } = await setup();
    expect(provider.capabilities).toMatchObject({
      strongEtag: true,
      mtimeControl: true,
      resumableUpload: true,
      conditionalWrite: false,
      sharing: false,
      liveSync: false,
    });
  });

  it("uses the md5 of the content as the etag, and keeps it when identical bytes are written again", async () => {
    const { provider } = await setup();
    const first = await provider.write(note("n1"), "hello");
    expect(first).toBe(md5("hello"));
    expect(await provider.write(note("n1"), "hello")).toBe(first);
    expect(await provider.write(note("n1"), "hello!")).not.toBe(first);
  });
});

// Drive enforces nothing, so the provider looks first. These are the contract's own checks,
// run although the capability says the server does not enforce them.
describe("Drive provider: conditional writes, checked before the write", () => {
  const checks = CONTRACT.filter((c) => /current etag|stale etag|requireAbsent/.test(c.name));
  it("found the three checks", () => {
    expect(checks).toHaveLength(3);
  });
  for (const check of checks) {
    it(check.name, async () => {
      await runCheck(check, await createDriveHarness());
    });
  }
});

describe("Drive provider: names that are not unique", () => {
  it("keeps the oldest of two folders with one name, moves the other's contents over and removes it", async () => {
    const h = await setup();
    h.seed(`${NB}/notes/a.json`, "in the oldest");
    h.clock.t += 10;
    const dup = h.server.injectDuplicate(`${NB}/notes`);
    h.server.seedChild(dup, "b.json", "in the duplicate");
    expect(h.server.countNamed(`${NB}/notes`)).toBe(2);

    const names = (await h.provider.list(`${NB}/notes`)).map((i) => i.name).sort();
    expect(names).toEqual(["a.json", "b.json"]);
    expect(h.server.countNamed(`${NB}/notes`)).toBe(1);
    expect(h.server.nodes.get(dup).gone).not.toBeNull();
    expect(h.stored(`${NB}/notes/b.json`)).toBe("in the duplicate");
  });

  it("keeps the oldest of two files with one name, reads it, and removes the other", async () => {
    const h = await setup();
    h.seed(note("x"), "oldest");
    h.clock.t += 10;
    h.server.injectDuplicate(note("x"), "younger");
    expect((await h.provider.read(note("x"))).content).toBe("oldest");
    expect(h.server.countNamed(note("x"))).toBe(1);
  });

  it("lists every path once when a folder exists twice, and settles the duplicates", async () => {
    const h = await setup();
    h.seed(note("a"), "first a");
    h.clock.t += 10;
    const dup = h.server.injectDuplicate(`${NB}/notes`);
    h.server.seedChild(dup, "b.json", "b");
    h.server.seedChild(dup, "a.json", "second a");

    const paths = (await h.provider.listTree("/NoteBerg")).map((i) => i.path).sort();
    expect(paths).toEqual([note("a"), note("b")]);
    expect(h.server.countNamed(`${NB}/notes`)).toBe(1);
    expect(h.server.countNamed(note("a"))).toBe(1);
    expect(h.stored(note("a"))).toBe("first a");
  });

  it("tells two names that differ only in case apart, each with its own content", async () => {
    const { provider } = await setup();
    await provider.write(`${NB}/notes/A.json`, "upper");
    await provider.write(`${NB}/notes/a.json`, "lower");
    expect((await provider.read(`${NB}/notes/A.json`)).content).toBe("upper");
    expect((await provider.read(`${NB}/notes/a.json`)).content).toBe("lower");
    expect((await provider.list(`${NB}/notes`)).map((i) => i.name).sort()).toEqual([
      "A.json",
      "a.json",
    ]);
  });

  it("finds a file whose name has a quote or a backslash in it", async () => {
    const { provider, makeProvider } = await setup();
    const name = `${NB}/notes/it's a \\ test.json`;
    await provider.write(name, "x");
    // another instance has no cache: it has to find the file by name
    expect((await makeProvider().read(name)).content).toBe("x");
  });
});

describe("Drive provider: a listing that lags behind writes", () => {
  it("lists what it wrote and etags that match, while the index still knows nothing", async () => {
    const h = await setup();
    h.server.setIndexLag(60_000);
    const etag = await h.provider.write(note("n1"), "v1");

    // the lag is real: a provider that knows nothing of the write sees nothing
    expect(await h.makeProvider().list(`${NB}/notes`)).toEqual([]);

    const listed = await h.provider.list(`${NB}/notes`);
    expect(listed.map((i) => [i.path, i.etag])).toEqual([[note("n1"), etag]]);
    const tree = await h.provider.listTree("/NoteBerg");
    expect(tree.find((i) => i.path === note("n1"))?.etag).toBe(etag);
    expect(await h.provider.etagOf(note("n1"))).toBe(etag);
  });

  it("does not list what it deleted, while the index still shows it", async () => {
    const h = await setup();
    h.seed(note("n1"), "x");
    h.server.setIndexLag(60_000);
    await h.provider.remove(note("n1"));
    expect(await h.makeProvider().list(`${NB}/notes`)).toHaveLength(1); // stale index
    expect(await h.provider.list(`${NB}/notes`)).toEqual([]);
    expect(await h.provider.listTree("/NoteBerg")).toEqual([]);
  });

  it("lists the etag of its latest write, not the older one the index has", async () => {
    const h = await setup();
    h.server.setIndexLag(30_000);
    await h.provider.write(note("n1"), "v1");
    h.clock.t += 30_000; // the index now knows v1
    const second = await h.provider.write(note("n1"), "v2");
    expect(
      await h
        .makeProvider()
        .list(`${NB}/notes`)
        .then((l) => l[0].etag),
    ).toBe(md5("v1"));
    expect((await h.provider.list(`${NB}/notes`))[0].etag).toBe(second);
    expect((await h.provider.read(note("n1"))).etag).toBe(second);
  });

  it("does not bring back a file another device deleted just now, although this provider wrote it a moment ago", async () => {
    const h = await setup();
    await h.provider.write(note("n1"), "mine");
    await h.provider.write(note("n2"), "also mine");
    h.server.files.delete(note("n2")); // another device removes it (the clock has not moved)
    expect((await h.provider.list(`${NB}/notes`)).map((i) => i.name)).toEqual(["n1.json"]);
    expect((await h.provider.listTree("/NoteBerg")).map((i) => i.path)).toEqual([note("n1")]);
  });

  it("asks Drive about a file of its own that the listing does not show yet, instead of trusting its memory", async () => {
    const h = await setup();
    h.server.setIndexLag(60_000);
    await h.provider.write(note("n1"), "mine");
    const before = h.server.requests.length;
    await h.provider.list(`${NB}/notes`);
    const looked = h.server.requests
      .slice(before)
      .filter((r) => /^\/drive\/v3\/files\/[^/]+$/.test(r.path) && r.method === "GET");
    expect(looked).toHaveLength(1); // one read by ID for the one file the listing lacks
  });

  it("lists exactly what Drive has once the lag and the grace period are over", async () => {
    const h = await setup();
    h.server.setIndexLag(1000);
    await h.provider.write(note("n1"), "v1");
    h.clock.t += 10 * 60_000;
    const items = await h.provider.list(`${NB}/notes`);
    expect(items.map((i) => i.etag)).toEqual([md5("v1")]);
  });
});

describe("Drive provider: a create whose answer is lost", () => {
  it("does not leave a second file when the write is tried again", async () => {
    const h = await setup();
    h.server.setIndexLag(60_000); // the file is not listed: the provider cannot find it by name
    h.server.loseNextAnswer({ method: "POST", pathMatch: "/upload/drive/v3/files" });
    await expect(h.provider.write(note("n1"), "first try")).rejects.toThrow(/lost/);
    expect(h.server.countNamed(note("n1"))).toBe(1); // it did go through

    const etag = await h.provider.write(note("n1"), "second try");
    expect(h.server.countNamed(note("n1"))).toBe(1);
    expect(h.stored(note("n1"))).toBe("second try");
    expect(etag).toBe(md5("second try"));
  });

  it("does not leave a second folder when mkdir is tried again", async () => {
    const h = await setup();
    h.server.setIndexLag(60_000);
    h.server.loseNextAnswer({ method: "POST", pathMatch: "/drive/v3/files" });
    await expect(h.provider.mkdir(`${NB}/notes/sub`)).rejects.toThrow(/lost/);
    expect(h.server.countNamed(`${NB}/notes/sub`)).toBe(1);
    await h.provider.mkdir(`${NB}/notes/sub`);
    expect(h.server.countNamed(`${NB}/notes/sub`)).toBe(1);
  });

  it("writes the content on top when the retry finds the earlier file", async () => {
    const h = await setup();
    h.server.setIndexLag(60_000);
    h.server.loseNextAnswer({ method: "POST", pathMatch: "/upload/drive/v3/files" });
    await h.provider.write(note("n1"), "old").catch(() => {});
    await h.provider.write(note("n1"), "new");
    expect(h.stored(note("n1"))).toBe("new");
  });
});

describe("Drive provider: uploads", () => {
  it("sends a small file as one multipart request, never with If-Match", async () => {
    const h = await setup();
    await h.provider.write(note("n1"), "small", { ifMatch: null });
    const uploads = h.server.requests.filter((r) => r.path.startsWith("/upload/"));
    expect(uploads).toHaveLength(1);
    expect(uploads[0].query.uploadType).toBe("multipart");
    expect(h.server.requests.every((r) => r.headers["if-match"] === undefined)).toBe(true);
  });

  it("sends a large file in chunks of a multiple of 256 KiB, serially, without a login header on the session address", async () => {
    const h = await setup();
    const provider = h.makeProvider({ chunkSize: 1024, uploadChunkBytes: 262_144 });
    const bytes = Uint8Array.from({ length: 600_000 }, (_, i) => (i * 7 + 3) % 256);
    await provider.write(`${NB}/notes/big.bin`, new Blob([bytes]));
    expect(Array.from(h.storedBytes(`${NB}/notes/big.bin`))).toEqual(Array.from(bytes));

    const puts = h.server.requests.filter((r) => r.method === "PUT");
    expect(puts.map((r) => r.headers["content-range"])).toEqual([
      "bytes 0-262143/600000",
      "bytes 262144-524287/600000",
      "bytes 524288-599999/600000",
    ]);
    expect(puts.every((r) => r.headers.authorization === undefined)).toBe(true);
  });

  it("gives up when Google keeps answering 'resume' to the last chunk, instead of asking forever", async () => {
    const h = await setup();
    const resume = {
      ok: false,
      status: 308,
      headers: { get: () => null },
      json: async () => ({}),
      text: async () => "",
    };
    const provider = h.makeProvider({
      chunkSize: 16,
      http: async (url, init) =>
        init?.method === "PUT" && String(url).includes("upload_id")
          ? resume
          : (await import("@tauri-apps/plugin-http")).fetch(url, init),
    });
    await expect(
      provider.write(note("n1"), "a content that is longer than sixteen bytes"),
    ).rejects.toThrow(/did not complete/);
  });

  it("continues from where Google says it is when it has received less than was sent", async () => {
    const h = await setup();
    const { fetch } = await import("@tauri-apps/plugin-http");
    let first = true;
    const provider = h.makeProvider({
      chunkSize: 1024,
      uploadChunkBytes: 524_288,
      http: async (url, init) => {
        const sent = String(url).includes("upload_id") && init?.method === "PUT";
        if (sent && first) {
          first = false; // Google keeps only the first 256 KiB of a 512 KiB chunk
          await fetch(url, {
            ...init,
            headers: { ...init.headers, "Content-Range": `bytes 0-262143/600000` },
            body: init.body.slice(0, 262_144),
          });
          return {
            ok: false,
            status: 308,
            headers: { get: () => "bytes=0-262143" },
            text: async () => "",
          };
        }
        return fetch(url, init);
      },
    });
    const bytes = Uint8Array.from({ length: 600_000 }, (_, i) => (i * 5 + 1) % 256);
    await provider.write(`${NB}/notes/big.bin`, new Blob([bytes]));
    expect(Array.from(h.storedBytes(`${NB}/notes/big.bin`))).toEqual(Array.from(bytes));
  });

  it("replaces the content of an existing large file", async () => {
    const h = await setup();
    const provider = h.makeProvider({ chunkSize: 16 });
    await provider.write(note("n1"), "short");
    await provider.write(note("n1"), "a content that is longer than sixteen bytes");
    expect(h.stored(note("n1"))).toBe("a content that is longer than sixteen bytes");
    expect(h.server.countNamed(note("n1"))).toBe(1);
  });

  it("sets the modification time of a large file as well", async () => {
    const h = await setup();
    const provider = h.makeProvider({ chunkSize: 16 });
    const mtime = Date.UTC(2021, 1, 3, 4, 5, 6);
    await provider.write(note("n1"), "a content that is longer than sixteen bytes", { mtime });
    expect((await provider.list(`${NB}/notes`))[0].lastModified).toBe(mtime);
  });
});

describe("Drive provider: Google's own errors", () => {
  it("waits out a 403 userRateLimitExceeded like a 429, and succeeds", async () => {
    const h = await setup();
    h.server.failNext({ pathMatch: "/upload/", status: 403, reason: "userRateLimitExceeded" });
    const before = h.requestCount();
    await h.provider.write(note("n1"), "x");
    expect(h.stored(note("n1"))).toBe("x");
    expect(h.requestCount() - before).toBeGreaterThanOrEqual(2);
  });

  it("does not retry a 403 storageQuotaExceeded, and reports its reason", async () => {
    const h = await setup();
    h.server.setQuota(1);
    const error = await h.provider.write(note("n1"), "12345").catch((e) => e);
    expect(error.status).toBe(403);
    expect(error.code).toBe("storageQuotaExceeded");
    expect(h.server.requests.filter((r) => r.path.startsWith("/upload/"))).toHaveLength(1);
  });

  it("does not retry a 403 insufficientPermissions either (the user left the Drive permission unticked)", async () => {
    const h = await setup();
    const { access_token } = h.server.issueTokens({ scopes: ["openid", "email"] });
    await h.tokenStore.setSession({
      accessToken: access_token,
      refreshToken: "x",
      expiresInSeconds: 3599,
      account: null,
    });
    const error = await h.provider.read(note("n1")).catch((e) => e);
    expect(error.status).toBe(403);
    expect(error.code).toBe("insufficientPermissions");
  });
});

describe("Drive provider: the login", () => {
  it("renews an access token that Google no longer accepts, once, and goes on", async () => {
    const h = await setup();
    await h.provider.write(note("n1"), "x");
    h.server.revokeAccessTokens();
    expect((await h.provider.read(note("n1"))).content).toBe("x");
    h.server.revokeAccessTokens(); // and again: the refresh token is not used up (Google does not rotate)
    expect((await h.provider.read(note("n1"))).content).toBe("x");
  });

  it("asks for a new sign-in when the user withdrew the access", async () => {
    const h = await setup();
    h.server.revokeGrants();
    await expect(h.provider.read(note("n1"))).rejects.toMatchObject({ code: "reauth_required" });
    expect(await h.tokenStore.needsReauth()).toBe(true);
    expect(await h.provider.isAuthenticated()).toBe(false);
  });

  it("asks for a new sign-in a week later while the consent screen is in Testing status", async () => {
    const h = await setup();
    h.clock.t += 8 * 24 * 3600 * 1000;
    await expect(h.provider.read(note("n1"))).rejects.toMatchObject({ code: "reauth_required" });
  });

  it("names the account by its opaque ID, not its e-mail address", async () => {
    const h = await setup();
    expect(await h.provider.getUserId()).toBe(h.server.account.sub);
    await h.provider.disconnect();
    expect(await h.provider.getUserId()).toBeNull();
  });
});

describe("Drive provider: folders another device changes", () => {
  it("fails a write below a folder that was purged meanwhile with 409 and creates nothing", async () => {
    const h = await setup();
    await h.provider.mkdir(`${NB}/notes/sub`);
    h.server.files.delete(`${NB}/notes/sub`);
    const error = await h.provider.write(`${NB}/notes/sub/x.json`, "x").catch((e) => e);
    expect(error.status).toBe(409);
    expect(h.has(`${NB}/notes/sub`)).toBe(false);
  });

  it("makes a purged folder again once it is looked at again (after 30 s)", async () => {
    const h = await setup();
    await h.provider.mkdir(`${NB}/notes/sub`);
    h.server.files.delete(`${NB}/notes/sub`);
    await h.provider.mkdir(`${NB}/notes/sub`); // trusted for a while, like on OneDrive
    h.clock.t += 31_000;
    await h.provider.mkdir(`${NB}/notes/sub`);
    expect(h.has(`${NB}/notes/sub`)).toBe(true);
    await h.provider.write(`${NB}/notes/sub/x.json`, "x");
    expect(h.stored(`${NB}/notes/sub/x.json`)).toBe("x");
  });

  it("reads and lists a notebook that was purged as not there", async () => {
    const h = await setup();
    await h.provider.write(note("n1"), "x");
    h.server.files.delete(NB);
    h.clock.t += 31_000;
    expect((await h.provider.read(note("n1"))).content).toBeNull();
    expect(await h.provider.list(`${NB}/notes`)).toEqual([]);
    expect(await h.provider.etagOf(note("n1"))).toBeNull();
  });

  it("finds a file by name that another device wrote", async () => {
    const h = await setup();
    h.seed(note("theirs"), "from the other device");
    expect((await h.provider.read(note("theirs"))).content).toBe("from the other device");
    await h.provider.write(note("theirs"), "mine");
    expect(h.server.countNamed(note("theirs"))).toBe(1);
  });

  it("writes on top of a file another device deleted and the cache still knows", async () => {
    const h = await setup();
    await h.provider.write(note("n1"), "v1");
    h.server.files.delete(note("n1"));
    await h.provider.write(note("n1"), "v2");
    expect(h.stored(note("n1"))).toBe("v2");
    expect(h.server.countNamed(note("n1"))).toBe(1);
  });
});

// SEEN on the real service (2026-11-26): deleting a folder deletes what is in it by itself, a
// moment later. The provider does not do that work: one request, whatever the folder holds.
describe("Drive provider: removing a folder", () => {
  const deletes = (h) => h.server.requests.filter((r) => r.method === "DELETE");

  it("is one request, however much the folder holds, and Drive takes the contents along", async () => {
    const h = await setup();
    await h.provider.write(note("a"), "a");
    await h.provider.write(note("b"), "b");
    await h.provider.mkdir(`${NB}/notes/a_media`);
    await h.provider.write(`${NB}/notes/a_media/m1.bin`, new Blob([new Uint8Array(100)]));
    await h.provider.write(`${NB}/_notebook.json`, "{}");

    await h.provider.remove(NB);

    expect(deletes(h)).toHaveLength(1);
    expect(h.has(NB)).toBe(false);
    h.clock.t += 3000; // what Drive does by itself
    expect(h.server.orphans()).toEqual([]);
    const live = [...h.server.nodes.values()].filter((n) => n.gone === null && !n.isRoot);
    expect(live.map((n) => n.name)).toEqual(["notebooks"]);
  });

  it("is one request for a folder that is not in its cache as well", async () => {
    const h = await setup();
    h.seed(note("a"), "a");
    h.seed(`${NB}/notes/a_media/m1.bin`, "m");
    await h.makeProvider().remove(`${NB}/notes`);
    expect(deletes(h)).toHaveLength(1);
    expect(h.has(`${NB}/notes`)).toBe(false);
  });

  it("removes a single file without touching its neighbours", async () => {
    const h = await setup();
    await h.provider.write(note("a"), "a");
    await h.provider.write(note("b"), "b");
    await h.provider.remove(note("a"));
    expect(h.has(note("a"))).toBe(false);
    expect(h.stored(note("b"))).toBe("b");
  });

  it("does not list what was below a folder it just removed, while Drive still has it", async () => {
    const h = await setup();
    await h.provider.write(note("a"), "a");
    await h.provider.remove(NB);
    expect(h.server.orphans().length).toBeGreaterThan(0); // Drive has not caught up yet
    expect(await h.provider.listTree("/NoteBerg")).toEqual([]);
    expect(await h.provider.list(`${NB}/notes`)).toEqual([]);
  });
});

describe("Drive provider: a folder that is gone, in the cache and on Drive", () => {
  it("lists a folder that another device purged meanwhile as empty, once Drive has taken its contents along", async () => {
    const h = await setup();
    await h.provider.write(note("a"), "a");
    await h.provider.list(`${NB}/notes`); // now in the cache
    h.server.files.delete(`${NB}/notes`); // purged elsewhere; the cache still trusts it for 30 s
    h.clock.t += 11_000; // Drive is done with the contents; what was written here is not laid over listings any more
    expect(await h.provider.list(`${NB}/notes`)).toEqual([]);
    expect(await h.provider.listFolders(`${NB}/notes`)).toEqual([]);
  });

  it("lists a folder whose ID Drive never heard of as empty (that is a 404)", async () => {
    const h = await setup();
    await h.provider.list(`${NB}/notes`);
    h.server.nodes.delete(h.server.idOf(`${NB}/notes`));
    expect(await h.provider.list(`${NB}/notes`)).toEqual([]);
  });

  it("reads and asks for the etag of a file in such a folder as not there", async () => {
    const h = await setup();
    await h.provider.write(note("a"), "a");
    h.server.files.delete(`${NB}/notes`);
    h.clock.t += 31_000; // the cache has to look again
    expect((await h.provider.read(note("a"))).content).toBeNull();
    expect(await h.provider.etagOf(note("a"))).toBeNull();
  });

  it("removes inside such a folder without failing", async () => {
    const h = await setup();
    await h.provider.write(note("a"), "a");
    h.server.files.delete(NB);
    await expect(h.provider.remove(note("a"))).resolves.toBe(true);
    await expect(h.provider.remove(`${NB}/notes`)).resolves.toBe(true);
  });
});

describe("Drive provider: orphans another device or an older version left behind", () => {
  it("lists the tree without them, with one listing, and removes them", async () => {
    const h = await setup();
    h.seed(note("keep"), "keep");
    h.seed("/NoteBerg/notebooks/gone/notes/a.json", "orphan");
    h.seed("/NoteBerg/notebooks/gone/notes/a_media/m.bin", "orphan");
    h.server.files.delete("/NoteBerg/notebooks/gone"); // what an older version's remove left
    expect(h.server.orphans()).toHaveLength(1); // the notes folder; the rest hangs below it
    const before = listRequests(h).length;

    const tree = await h.provider.listTree("/NoteBerg");

    expect(tree.map((i) => i.path)).toEqual([note("keep")]);
    expect(listRequests(h).length - before).toBe(1); // no fallback to walking every folder
    expect(h.server.orphans()).toEqual([]); // cleaned up, and everything below them
    const files = [...h.server.nodes.values()].filter(
      (n) => n.gone === null && n.mimeType !== "application/vnd.google-apps.folder",
    );
    expect(files.map((n) => n.name)).toEqual(["keep.json"]);
  });

  it("does not delete a file whose parent folder is only missing from a lagging listing", async () => {
    const h = await setup();
    await h.provider.mkdir(`${NB}/notes/fresh`);
    await h.provider.write(`${NB}/notes/fresh/x.json`, "x");
    // The index knows the file but not yet its folder
    const folder = h.server.nodes.get(h.server.idOf(`${NB}/notes/fresh`));
    folder.history = [{ at: h.clock.t + 60_000, state: folder.history.at(-1).state }];
    const other = h.makeProvider(); // another device: no overlay of its own to hide the lag

    await other.listTree("/NoteBerg");

    expect(h.has(`${NB}/notes/fresh/x.json`)).toBe(true); // the parent exists: nothing was removed
    expect(h.stored(`${NB}/notes/fresh/x.json`)).toBe("x");
  });
});

// Drive has no "write to this path": without help every file costs a lookup first. The listing
// of the tree (and the provider's own writes) tell the IDs and checksums, so a sync of many
// notes does not need to ask again for each one.
describe("Drive provider: requests per file after a listing", () => {
  const since = (h, from) => h.server.requests.slice(from);
  const lookups = (reqs) =>
    reqs.filter((r) => r.path === "/drive/v3/files" && r.method === "GET" && r.query.q);
  const metadata = (reqs) =>
    reqs.filter(
      (r) =>
        /^\/drive\/v3\/files\/[^/]+$/.test(r.path) &&
        !r.path.endsWith("/generateIds") &&
        r.method === "GET" &&
        !r.query.alt,
    );
  const downloads = (reqs) => reqs.filter((r) => r.query.alt === "media");
  const uploads = (reqs) => reqs.filter((r) => r.path.startsWith("/upload/"));

  async function listed(files = 20) {
    const h = await setup();
    for (let i = 0; i < files; i++) h.seed(note(`n${i}`), `content ${i}`);
    const device = h.makeProvider(); // another device: knows nothing but what it lists
    await device.listTree("/NoteBerg");
    return { h, device };
  }

  it("reads a file with one request: the download", async () => {
    const { h, device } = await listed();
    const from = h.server.requests.length;
    for (let i = 0; i < 20; i++) {
      const read = await device.read(note(`n${i}`));
      expect(read.content).toBe(`content ${i}`);
      expect(read.etag).toBe(md5(`content ${i}`));
    }
    const reqs = since(h, from);
    expect(downloads(reqs)).toHaveLength(20);
    expect(reqs).toHaveLength(20); // no lookup by name, no separate look at the metadata
  });

  it("creates a new file with one request, once the folder was listed and the file is not in it", async () => {
    const { h, device } = await listed(2);
    const from = h.server.requests.length;
    for (let i = 0; i < 20; i++) await device.write(note(`new${i}`), `new ${i}`);
    const reqs = since(h, from);
    expect(uploads(reqs)).toHaveLength(20);
    expect(lookups(reqs)).toHaveLength(0);
    expect(metadata(reqs)).toHaveLength(0);
    expect(reqs.length).toBeLessThanOrEqual(21); // the uploads, and one batch of reserved IDs
    expect(h.server.countNamed(note("new7"))).toBe(1);
  });

  it("updates a file it knows from the listing with one request, when no etag is checked", async () => {
    const { h, device } = await listed(10);
    const from = h.server.requests.length;
    for (let i = 0; i < 10; i++) await device.write(note(`n${i}`), `changed ${i}`);
    const reqs = since(h, from);
    expect(uploads(reqs)).toHaveLength(10);
    expect(reqs).toHaveLength(10);
    expect(h.stored(note("n3"))).toBe("changed 3");
    expect(h.server.countNamed(note("n3"))).toBe(1);
  });

  it("still looks at Drive for the etag it is told to check (ifMatch): one look by ID, no lookup by name", async () => {
    const { h, device } = await listed(5);
    const etag = md5("content 2");
    const from = h.server.requests.length;
    await device.write(note("n2"), "changed", { ifMatch: etag });
    const reqs = since(h, from);
    expect(metadata(reqs)).toHaveLength(1);
    expect(lookups(reqs)).toHaveLength(0);
    // and a change made elsewhere meanwhile is noticed
    h.server.seed(note("n2"), "someone else changed it");
    await expect(
      device.write(note("n2"), "mine", { ifMatch: md5("changed") }),
    ).rejects.toMatchObject({
      status: 412,
    });
  });

  it("still asks Drive whether a file exists when it is told to create it only if it does not (requireAbsent)", async () => {
    const { h, device } = await listed(2);
    // another device creates it after the listing: the listing cannot know
    h.server.seed(note("race"), "from the other device");
    await expect(device.write(note("race"), "mine", { requireAbsent: true })).rejects.toMatchObject(
      {
        status: 412,
      },
    );
    expect(h.stored(note("race"))).toBe("from the other device");
  });

  it("does not trust what it knows once Drive says otherwise: a file deleted elsewhere reads as gone, and is written anew", async () => {
    const { h, device } = await listed(3);
    h.server.files.delete(note("n1"));
    expect((await device.read(note("n1"))).content).toBeNull();
    h.server.files.delete(note("n2"));
    await device.write(note("n2"), "again");
    expect(h.stored(note("n2"))).toBe("again");
    expect(h.server.countNamed(note("n2"))).toBe(1);
  });

  it("stops trusting its knowledge after a while, and asks Drive again", async () => {
    const { h, device } = await listed(3);
    h.clock.t += 6 * 60_000;
    const from = h.server.requests.length;
    await device.read(note("n1"));
    expect(lookups(since(h, from)).length).toBeGreaterThan(0);
  });

  it("learns the files of a folder from listing that folder, too", async () => {
    const h = await setup();
    for (let i = 0; i < 5; i++) h.seed(note(`n${i}`), `content ${i}`);
    const device = h.makeProvider();
    await device.list(`${NB}/notes`);
    const from = h.server.requests.length;
    for (let i = 0; i < 5; i++) await device.read(note(`n${i}`));
    expect(since(h, from)).toHaveLength(5);
  });

  it("replaces what it knew of a folder by what a new listing of it shows: a file deleted elsewhere is known to be gone", async () => {
    const { h, device } = await listed(3);
    h.server.files.delete(note("n1")); // another device deletes it
    await device.list(`${NB}/notes`); // the next listing of the folder shows that
    const from = h.server.requests.length;
    expect((await device.read(note("n1"))).content).toBeNull();
    expect(since(h, from)).toHaveLength(0); // known to be absent: not even a request to find out
  });

  it("forgets what it knew of a file it removed, and of a folder's files", async () => {
    const { device } = await listed(3);
    await device.remove(note("n0"));
    expect((await device.read(note("n0"))).content).toBeNull();
    await device.remove(`${NB}/notes`);
    expect((await device.read(note("n1"))).content).toBeNull();
  });

  it("reserves its file IDs in larger batches", async () => {
    const { h, device } = await listed(1);
    const from = h.server.requests.length;
    for (let i = 0; i < 60; i++) await device.write(note(`ids${i}`), "x");
    const ids = since(h, from).filter((r) => r.path === "/drive/v3/files/generateIds");
    expect(ids).toHaveLength(1);
  });
});

describe("Drive provider: listing a whole tree", () => {
  it("needs one listing request for the tree, however many folders there are", async () => {
    const h = await setup();
    for (let nb = 0; nb < 3; nb++) {
      for (let n = 0; n < 20; n++) h.seed(`/NoteBerg/notebooks/nb${nb}/notes/n${n}.json`, "x");
    }
    const before = listRequests(h).length;
    const tree = await h.provider.listTree("/NoteBerg");
    expect(tree).toHaveLength(60);
    expect(listRequests(h).length - before).toBe(1);
  });

  it("is complete across pages", async () => {
    const h = await setup();
    for (let n = 0; n < 7; n++) h.seed(`${NB}/notes/n${n}.json`, "x");
    h.setPageSize(2);
    const tree = await h.provider.listTree("/NoteBerg");
    expect(tree.map((i) => i.path).sort()).toEqual(
      Array.from({ length: 7 }, (_, n) => note(`n${n}`)),
    );
  });

  it("lists only below the root it is asked for", async () => {
    const h = await setup();
    h.seed(note("a"), "a");
    h.seed("/NoteBerg/notebooks/nb2/_notebook.json", "b");
    const tree = await h.provider.listTree(`${NB}/notes`);
    expect(tree.map((i) => i.path)).toEqual([note("a")]);
  });
});
