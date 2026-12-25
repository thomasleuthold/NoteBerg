/**
 * The SyncProvider contract as executable checks.
 *
 * Written from the requirements in ../SyncProvider.js, NOT from any provider's
 * code. Every provider runs this same list (describeProviderContract); the meta
 * test (providerContract.meta.test.js) runs it against a reference provider and
 * against deliberately broken ones to prove that each check can fail.
 *
 * A check is { name, requires?, run(harness) }. `run` throws when the provider
 * violates the requirement. `requires(capabilities, provider)` skips a check for
 * providers that declare they do not offer the behaviour.
 *
 * The harness is what a backend (a mock server, an in-memory fake) has to offer
 * besides the provider itself:
 *   provider                       the SyncProvider under test
 *   makeProvider({chunkSize, retryDelayMs})  a fresh provider with these limits
 *   (every helper below may be async; the contract awaits each one)
 *   seed(path, content)            put a file on the server directly, parents included
 *   seedFolder(path)               create a folder on the server directly, parents included
 *   stored(path)                   text on the server, null when absent
 *   storedBytes(path)              bytes on the server, null when absent
 *   has(path)                      a file or folder exists on the server
 *   failNextWrite({status, retryAfter}) the next write (PUT) fails once
 *   failEveryWrite({status})            every write fails until clearFaults()
 *   clearFaults()
 *   setPageSize(n)                 the server lists n items per page (no-op where it does not page)
 *   requestCount()                 HTTP requests the server has seen
 *   signOut()                      forget the login
 */
import { expect, vi } from "vitest";
import { assertProvider } from "../SyncProvider.js";
import { blobBytes } from "../utils.js";

const NB = "/NoteBerg/notebooks/nb1";
const notePath = (id) => `${NB}/notes/${id}.json`;

function patternBytes(length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + 7) % 256;
  return bytes;
}

const sortedPaths = (items) => items.map((i) => i.path).sort();

/** Seed the small tree most listing checks use. Returns the file paths. */
async function seedTree(h) {
  const files = [
    `${NB}/_notebook.json`,
    notePath("a"),
    notePath("b"),
    `${NB}/notes/a_media/m1.bin`,
    "/NoteBerg/notebooks/nb2/_notebook.json",
    "/NoteBerg/quickNotes/q1.json",
  ];
  for (const f of files) await h.seed(f, `content of ${f}`);
  return files;
}

async function expectRejectsWithStatus(promise, status) {
  let error = null;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error, "expected the call to reject").not.toBeNull();
  expect(error.status).toBe(status);
}

export const CONTRACT = [
  {
    name: "declares an id, every capability as true or false, and every method",
    run: async ({ provider }) => {
      expect(() => assertProvider(provider)).not.toThrow();
    },
  },

  // ─── write and read ────────────────────────────────────────────────────────
  {
    name: "write then read returns the same text and an etag without quotes",
    run: async ({ provider }) => {
      const etag = await provider.write(notePath("n1"), '{"id":"n1","title":"Hello"}');
      expect(typeof etag).toBe("string");
      expect(etag).not.toBe("");
      expect(etag).not.toMatch(/"/);
      const read = await provider.read(notePath("n1"));
      expect(read.content).toBe('{"id":"n1","title":"Hello"}');
    },
  },
  {
    name: "rewriting a file changes its etag",
    run: async ({ provider }) => {
      const first = await provider.write(notePath("n1"), "one");
      const second = await provider.write(notePath("n1"), "two");
      expect(second).not.toBe(first);
    },
  },
  {
    name: "the etag from write, read, listing, tree listing and etagOf is the same value",
    run: async ({ provider }) => {
      const path = notePath("n1");
      const written = await provider.write(path, "same version");
      const read = await provider.read(path);
      const listed = (await provider.list(`${NB}/notes`)).find((i) => i.path === path);
      const treed = (await provider.listTree("/NoteBerg")).find((i) => i.path === path);
      const stat = await provider.etagOf(path);
      expect(read.etag).toBe(written);
      expect(listed?.etag).toBe(written);
      expect(treed?.etag).toBe(written);
      expect(stat).toBe(written);
    },
  },
  {
    name: "reading a file that is not there gives null content and null etag",
    run: async ({ provider }) => {
      expect(await provider.read(notePath("missing"))).toMatchObject({
        content: null,
        etag: null,
      });
    },
  },
  {
    name: "etagOf a file that is not there is null",
    run: async ({ provider }) => {
      expect(await provider.etagOf(notePath("missing"))).toBeNull();
    },
  },
  {
    // The engine creates folders itself (mkdir). An upload for a notebook that
    // another device purged must fail, not bring the folder back.
    name: "writing below a folder that does not exist fails with status 409 and creates nothing",
    run: async ({ provider, has }) => {
      await expectRejectsWithStatus(
        provider.write("/NoteBerg/notebooks/gone/notes/x.json", "x"),
        409,
      );
      expect(await has("/NoteBerg/notebooks/gone")).toBe(false);
      expect(await has("/NoteBerg/notebooks/gone/notes/x.json")).toBe(false);
    },
  },

  // ─── conditional writes ────────────────────────────────────────────────────
  {
    name: "a write with the current etag succeeds and returns a new etag",
    requires: (caps) => caps.conditionalWrite,
    run: async ({ provider, stored }) => {
      const path = notePath("n1");
      const etag = await provider.write(path, "v1");
      const next = await provider.write(path, "v2", { ifMatch: etag });
      expect(next).not.toBe(etag);
      expect(await stored(path)).toBe("v2");
    },
  },
  {
    name: "a write with a stale etag fails with status 412 and changes nothing",
    requires: (caps) => caps.conditionalWrite,
    run: async ({ provider, stored }) => {
      const path = notePath("n1");
      const stale = await provider.write(path, "v1");
      await provider.write(path, "v2");
      await expectRejectsWithStatus(provider.write(path, "v3", { ifMatch: stale }), 412);
      expect(await stored(path)).toBe("v2");
    },
  },
  {
    name: "requireAbsent creates a file once, then fails with status 412 and changes nothing",
    requires: (caps) => caps.conditionalWrite,
    run: async ({ provider, stored }) => {
      const path = `${NB}/_tombstones.json`;
      await provider.write(path, "first", { requireAbsent: true });
      await expectRejectsWithStatus(provider.write(path, "second", { requireAbsent: true }), 412);
      expect(await stored(path)).toBe("first");
    },
  },

  // ─── binary and large content ──────────────────────────────────────────────
  {
    name: "binary content round-trips byte for byte",
    run: async ({ provider, storedBytes, seedFolder }) => {
      await seedFolder(`${NB}/notes/n1_media`);
      const path = `${NB}/notes/n1_media/f1.bin`;
      const bytes = patternBytes(1024);
      await provider.write(path, new Blob([bytes], { type: "application/octet-stream" }));
      expect(Array.from(await storedBytes(path))).toEqual(Array.from(bytes));
      const read = await provider.read(path, { binary: true });
      expect(Array.from(await blobBytes(read.content))).toEqual(Array.from(bytes));
    },
  },
  {
    name: "a binary read reserves once before the body and hands back the release function",
    run: async ({ provider, seedFolder }) => {
      await seedFolder(`${NB}/notes/n1_media`);
      const path = `${NB}/notes/n1_media/f1.bin`;
      await provider.write(path, new Blob([patternBytes(256)]));
      const release = vi.fn();
      const reserve = vi.fn(async () => release);
      const read = await provider.read(path, { binary: true, reserve });
      expect(reserve).toHaveBeenCalledTimes(1);
      expect(reserve.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
      expect(read.releaseBudget).toBe(release);
    },
  },
  {
    name: "a text read never reserves",
    run: async ({ provider }) => {
      await provider.write(notePath("n1"), "text");
      const reserve = vi.fn(async () => () => {});
      await provider.read(notePath("n1"), { reserve });
      expect(reserve).not.toHaveBeenCalled();
    },
  },
  {
    name: "content larger than the chunk size is stored completely and reports a consistent etag",
    run: async ({ makeProvider, storedBytes, seedFolder }) => {
      await seedFolder(`${NB}/notes/n1_media`);
      const small = makeProvider({ chunkSize: 1024 });
      const path = `${NB}/notes/n1_media/big.bin`;
      const bytes = patternBytes(10 * 1024 + 7);
      const etag = await small.write(path, new Blob([bytes]));
      expect((await storedBytes(path)).length).toBe(bytes.length);
      expect(Array.from(await storedBytes(path))).toEqual(Array.from(bytes));
      expect(await small.etagOf(path)).toBe(etag);
    },
  },

  // ─── delete and mkdir ──────────────────────────────────────────────────────
  {
    name: "remove deletes a file, and removing a file that is not there is not an error",
    run: async ({ provider, has }) => {
      await provider.write(notePath("n1"), "x");
      expect(await provider.remove(notePath("n1"))).toBe(true);
      expect(await has(notePath("n1"))).toBe(false);
      expect(await provider.remove(notePath("n1"))).toBe(true);
    },
  },
  {
    name: "removing a folder removes everything below it",
    run: async ({ provider, has, seed }) => {
      await seed(`${NB}/notes/a.json`, "a");
      await seed(`${NB}/notes/a_media/m1.bin`, "m");
      await provider.remove(NB);
      expect(await has(NB)).toBe(false);
      expect(await has(`${NB}/notes/a.json`)).toBe(false);
      expect(await has(`${NB}/notes/a_media/m1.bin`)).toBe(false);
    },
  },
  {
    name: "mkdir can be called twice, and the folder then lists as empty",
    run: async ({ provider }) => {
      await provider.mkdir(`${NB}/notes`);
      await provider.mkdir(`${NB}/notes`);
      expect(await provider.list(`${NB}/notes`)).toEqual([]);
    },
  },
  {
    name: "mkdir creates a folder below an existing one, and it then shows up",
    run: async ({ provider, has }) => {
      await provider.mkdir(`${NB}/notes/sub`);
      expect(await has(`${NB}/notes/sub`)).toBe(true);
      const folders = await provider.listFolders(`${NB}/notes`);
      expect(folders.map((f) => f.name)).toEqual(["sub"]);
    },
  },

  // ─── listing ───────────────────────────────────────────────────────────────
  {
    name: "list returns the files one level below with name, full path, etag and lastModified",
    run: async ({ provider, seed }) => {
      await seed(notePath("a"), "a");
      await seed(notePath("b"), "b");
      await seed(`${NB}/notes/a_media/m1.bin`, "m");
      const items = await provider.list(`${NB}/notes`);
      expect(sortedPaths(items)).toEqual([notePath("a"), notePath("b")]);
      for (const item of items) {
        expect(item.name).toBe(item.path.split("/").pop());
        expect(item.isCollection).toBe(false);
        expect(typeof item.etag).toBe("string");
        expect(item.lastModified === null || Number.isFinite(item.lastModified)).toBe(true);
      }
    },
  },
  {
    name: "listFolders returns only the folders one level below",
    run: async ({ provider, seed }) => {
      await seed(notePath("a"), "a");
      await seed(`${NB}/notes/a_media/m1.bin`, "m");
      const folders = await provider.listFolders(`${NB}/notes`);
      expect(folders.map((f) => f.path)).toEqual([`${NB}/notes/a_media`]);
      expect(folders[0].name).toBe("a_media");
    },
  },
  {
    name: "listing a folder that is not there gives an empty list",
    run: async ({ provider }) => {
      expect(await provider.list("/NoteBerg/notebooks/none/notes")).toEqual([]);
      expect(await provider.listFolders("/NoteBerg/notebooks/none")).toEqual([]);
      expect(await provider.listTree("/NoteBerg/notebooks/none")).toEqual([]);
    },
  },
  {
    name: "listTree returns every file below the root at any depth, and no folders",
    run: async ({ provider, seed }) => {
      const files = await seedTree({ seed });
      const items = await provider.listTree("/NoteBerg");
      expect(sortedPaths(items)).toEqual([...files].sort());
      expect(items.every((i) => i.isCollection === false)).toBe(true);
    },
  },
  {
    name: "listings are complete when the server returns them in several pages",
    run: async ({ provider, seed, setPageSize }) => {
      const files = await seedTree({ seed });
      for (let i = 0; i < 5; i++) {
        const path = `${NB}/notes/extra${i}.json`;
        await seed(path, "x");
        files.push(path);
      }
      setPageSize(2);
      const tree = sortedPaths(await provider.listTree("/NoteBerg"));
      expect(tree).toEqual([...files].sort());
      expect(new Set(tree).size).toBe(tree.length);
      const level = sortedPaths(await provider.list(`${NB}/notes`));
      expect(level).toEqual(files.filter((f) => /\/notes\/[^/]+\.json$/.test(f)).sort());
    },
  },

  // ─── names ─────────────────────────────────────────────────────────────────
  {
    name: "names with spaces, umlauts, CJK and URL-special characters round-trip",
    run: async ({ provider }) => {
      const names = ["a b.json", "Übung ä ß.json", "笔记.json", "a#b%c+d&e=f.json"];
      for (const name of names) {
        const path = `${NB}/notes/${name}`;
        await provider.write(path, `body of ${name}`);
        expect((await provider.read(path)).content).toBe(`body of ${name}`);
      }
      const listed = await provider.list(`${NB}/notes`);
      expect(listed.map((i) => i.name).sort()).toEqual([...names].sort());
      expect(sortedPaths(listed)).toEqual(names.map((n) => `${NB}/notes/${n}`).sort());
    },
  },

  // ─── modification time ─────────────────────────────────────────────────────
  {
    name: "a written modification time shows up in the listing",
    requires: (caps) => caps.mtimeControl,
    run: async ({ provider }) => {
      const mtime = Date.UTC(2020, 0, 2, 3, 4, 5);
      await provider.write(notePath("n1"), "x", { mtime });
      const item = (await provider.list(`${NB}/notes`)).find((i) => i.path === notePath("n1"));
      expect(Math.abs(item.lastModified - mtime)).toBeLessThanOrEqual(1000);
    },
  },
  {
    name: "a provider that cannot set the modification time still accepts the option",
    requires: (caps) => !caps.mtimeControl,
    run: async ({ provider }) => {
      await expect(
        provider.write(notePath("n1"), "x", { mtime: Date.UTC(2020, 0, 2) }),
      ).resolves.toEqual(expect.any(String));
    },
  },

  // ─── failures ──────────────────────────────────────────────────────────────
  {
    name: "a failed write rejects with the HTTP status and stores nothing",
    requires: (caps) => !caps.retriesTransient,
    run: async ({ provider, failNextWrite, has }) => {
      failNextWrite({ status: 503 });
      await expectRejectsWithStatus(provider.write(notePath("n1"), "x"), 503);
      expect(await has(notePath("n1"))).toBe(false);
    },
  },
  {
    name: "a throttled write (429 with Retry-After) is retried and then succeeds",
    requires: (caps) => caps.retriesTransient,
    run: async ({ makeProvider, failNextWrite, stored, requestCount }) => {
      const provider = makeProvider({ retryDelayMs: 0 });
      failNextWrite({ status: 429, retryAfter: 0 });
      const before = requestCount();
      await provider.write(notePath("n1"), "x");
      expect(await stored(notePath("n1"))).toBe("x");
      expect(requestCount() - before).toBeGreaterThanOrEqual(2);
    },
  },
  {
    name: "a write that keeps failing gives up with the HTTP status",
    requires: (caps) => caps.retriesTransient,
    run: async ({ makeProvider, failEveryWrite, clearFaults, has }) => {
      const provider = makeProvider({ retryDelayMs: 0 });
      failEveryWrite({ status: 503 });
      try {
        await expectRejectsWithStatus(provider.write(notePath("n1"), "x"), 503);
      } finally {
        clearFaults();
      }
      expect(await has(notePath("n1"))).toBe(false);
    },
  },

  // ─── login ─────────────────────────────────────────────────────────────────
  {
    name: "disconnect, where a provider offers it, signs the provider out",
    requires: (_caps, provider) => typeof provider.disconnect === "function",
    run: async ({ provider }) => {
      expect(await provider.isAuthenticated()).toBe(true);
      await provider.disconnect();
      expect(await provider.isAuthenticated()).toBe(false);
    },
  },
  {
    name: "without a login the provider says so and every call rejects as not authenticated",
    run: async ({ provider, signOut }) => {
      expect(await provider.isAuthenticated()).toBe(true);
      await signOut();
      expect(await provider.isAuthenticated()).toBe(false);
      await expect(provider.read(notePath("n1"))).rejects.toThrow(/not authenticated/i);
      await expect(provider.write(notePath("n1"), "x")).rejects.toThrow(/not authenticated/i);
    },
  },
];

/**
 * The state every check starts from: the notebook's notes folder exists (the
 * engine always creates folders before it writes into them). Checks that need
 * more call seedFolder themselves.
 */
export async function prepare(harness) {
  await harness.seedFolder(`${NB}/notes`);
}

/** Run one check from the common starting state. */
export async function runCheck(check, harness) {
  await prepare(harness);
  await check.run(harness);
}

/**
 * Register the contract with vitest for one backend.
 * @param {string} name   provider name for the suite title
 * @param {() => Promise<object>|object} createHarness  a fresh harness per test
 * @param {{ describe: Function, it: Function, beforeEach: Function, afterEach: Function }} t  vitest's functions
 */
export function describeProviderContract(name, createHarness, t) {
  t.describe(`SyncProvider contract: ${name}`, () => {
    let harness;
    t.beforeEach(async () => {
      harness = await createHarness();
    });
    t.afterEach(async () => {
      await harness?.dispose?.();
    });
    for (const check of CONTRACT) {
      t.it(check.name, async (ctx) => {
        if (check.requires && !check.requires(harness.provider.capabilities, harness.provider)) {
          ctx.skip();
          return;
        }
        await runCheck(check, harness);
      });
    }
  });
}
