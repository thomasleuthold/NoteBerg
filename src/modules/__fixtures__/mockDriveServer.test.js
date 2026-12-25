/**
 * Self-tests of the Google Drive mock. The mock is only worth anything if it
 * behaves like Drive, so every behaviour pinned here is named: DOCUMENTED (Google's
 * reference says so) or ASSUMED (the author is not sure; the live contract run of
 * the Google provider has to confirm it, and this test changes if it does not).
 * Nothing here was recorded from the real service yet.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CLIENTS,
  FOLDER_MIME,
  MockDriveServer,
  SCOPE_APPDATA,
  sha256b64url,
  wireDriveServer,
} from "./mockDriveServer.js";

const API = "https://www.googleapis.com";
const TOKEN = "https://oauth2.googleapis.com/token";
const encoder = new TextEncoder();
const json = (response) => response.json();

function setup(options = {}) {
  const clock = { t: Date.UTC(2026, 10, 26, 12, 0, 0) };
  const server = new MockDriveServer({ now: () => clock.t, ...options });
  const { access_token } = server.issueTokens();
  const call = (method, url, { headers = {}, body, token = access_token } = {}) =>
    server.handle(url, {
      method,
      headers: token ? { Authorization: `Bearer ${token}`, ...headers } : headers,
      body,
    });
  return { server, clock, call, token: access_token };
}

function multipart(meta, content, boundary = "bnd") {
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--`);
  const media = typeof content === "string" ? encoder.encode(content) : content;
  const out = new Uint8Array(head.length + media.length + tail.length);
  out.set(head, 0);
  out.set(media, head.length);
  out.set(tail, head.length + media.length);
  return { body: out, headers: { "Content-Type": `multipart/related; boundary=${boundary}` } };
}

/** Create a file the way a provider has to: a multipart upload with the app data folder as parent. */
function createFile(
  call,
  name,
  content = "x",
  { parent = "appDataFolder", fields = "id,name", extra = {} } = {},
) {
  const { body, headers } = multipart({ name, parents: [parent], ...extra }, content);
  const params = new URLSearchParams({
    uploadType: "multipart",
    ...(fields === null ? {} : { fields }),
  });
  return call("POST", `${API}/upload/drive/v3/files?${params}`, { body, headers });
}

function createFolder(call, name, parent = "appDataFolder") {
  return call("POST", `${API}/drive/v3/files?fields=id,name`, {
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
    headers: { "Content-Type": "application/json" },
  });
}

function list(call, params = {}) {
  return call(
    "GET",
    `${API}/drive/v3/files?${new URLSearchParams({ spaces: "appDataFolder", ...params })}`,
  );
}

const getFile = (
  call,
  id,
  fields = "id,name,md5Checksum,version,parents,modifiedTime,size,trashed",
) => call("GET", `${API}/drive/v3/files/${id}?${new URLSearchParams({ fields })}`);

// ─── authentication of the API ───────────────────────────────────────────────
describe("Drive: access tokens", () => {
  it("answers 401 authError (UNAUTHENTICATED) without a token and with an expired one (documented)", async () => {
    const { server, clock, token } = setup();
    const none = await server.handle(`${API}/drive/v3/about?fields=user`, {
      method: "GET",
      headers: {},
    });
    expect(none.status).toBe(401);
    const body = await json(none);
    expect(body.error.errors[0].reason).toBe("authError");
    expect(body.error.status).toBe("UNAUTHENTICATED");

    clock.t += 3600 * 1000;
    const expired = await server.handle(`${API}/drive/v3/about?fields=user`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(expired.status).toBe(401);
  });

  it("answers 403 insufficientPermissions when the user left the Drive scope unticked (documented: granular consent)", async () => {
    const { server, call } = setup();
    const { access_token } = server.issueTokens({ scopes: ["openid", "email"] });
    const response = await list(call, { fields: "files(id)" }).then(() =>
      call("GET", `${API}/drive/v3/files?spaces=appDataFolder`, { token: access_token }),
    );
    expect(response.status).toBe(403);
    expect((await json(response)).error.errors[0].reason).toBe("insufficientPermissions");
  });

  it("requires `fields` on about.get and answers the account (documented)", async () => {
    const { call } = setup();
    const missing = await call("GET", `${API}/drive/v3/about`);
    expect(missing.status).toBe(400);
    const about = await json(await call("GET", `${API}/drive/v3/about?fields=user`));
    expect(about.user.emailAddress).toBe("test.user@gmail.com");
    expect(about.user.displayName).toBe("Test User");
  });
});

// ─── the app data folder and IDs ─────────────────────────────────────────────
describe("Drive: the app data folder", () => {
  it("is reachable under the alias appDataFolder, which names a real ID (documented)", async () => {
    const { call, server } = setup();
    const root = await json(await getFile(call, "appDataFolder", "id,name,mimeType"));
    expect(root.id).toBe(server.rootId);
    expect(root.id).not.toBe("appDataFolder");
    expect(root.mimeType).toBe(FOLDER_MIME);
  });

  it("cannot be deleted", async () => {
    const { call } = setup();
    expect((await call("DELETE", `${API}/drive/v3/files/appDataFolder`)).status).toBe(403);
  });

  it("answers 404 notFound for an unknown ID, with Google's message (documented)", async () => {
    const { call } = setup();
    const response = await getFile(call, "nope");
    expect(response.status).toBe(404);
    const body = await json(response);
    expect(body.error.message).toBe("File not found: nope.");
    expect(body.error.errors[0].reason).toBe("notFound");
  });

  it("only takes a file into the app data folder: no parent is a 403 (ASSUMED)", async () => {
    const { call } = setup();
    const { body, headers } = multipart({ name: "orphan.txt" }, "x");
    const response = await call("POST", `${API}/upload/drive/v3/files?uploadType=multipart`, {
      body,
      headers,
    });
    expect(response.status).toBe(403);
  });
});

// ─── creating files: fields, checksums, versions ─────────────────────────────
describe("Drive: a file's metadata", () => {
  it("answers only kind, id, name and mimeType unless `fields` asks for more (SEEN 2026-11-26)", async () => {
    const { call } = setup();
    const created = await json(await createFile(call, "a.json", "hello", { fields: null }));
    expect(Object.keys(created).sort()).toEqual(["id", "kind", "mimeType", "name"]);
    const got = await json(await call("GET", `${API}/drive/v3/files/${created.id}`));
    expect(got.md5Checksum).toBeUndefined();
    expect(got.parents).toBeUndefined();
  });

  it("answers {} to an empty `fields=` (SEEN 2026-11-26)", async () => {
    const { call } = setup();
    const created = await json(await createFile(call, "a.json", "hello", { fields: "" }));
    expect(created).toEqual({});
    expect(await json(await list(call, { fields: "" }))).toEqual({});
  });

  it("answers the fields asked for, in the nested form of a listing too (documented)", async () => {
    const { call } = setup();
    await createFile(call, "a.json", "hello");
    const result = await json(
      await list(call, { fields: "nextPageToken,files(id,name,md5Checksum,size,parents)" }),
    );
    expect(Object.keys(result.files[0]).sort()).toEqual([
      "id",
      "md5Checksum",
      "name",
      "parents",
      "size",
    ]);
    expect(result.nextPageToken).toBeUndefined();
  });

  it("refuses a field that does not exist with 400 (documented)", async () => {
    const { call } = setup();
    const created = await json(await createFile(call, "a.json"));
    expect((await getFile(call, created.id, "id,etag")).status).toBe(400);
    expect((await list(call, { fields: "files(id,etag)" })).status).toBe(400);
  });

  it("gives md5Checksum of the content (hex, 32 characters), and none for a folder (documented)", async () => {
    const { call } = setup();
    const file = await json(
      await createFile(call, "a.json", "hello", { fields: "id,md5Checksum,size" }),
    );
    expect(file.md5Checksum).toBe("5d41402abc4b2a76b9719d911017c592");
    expect(file.size).toBe("5");
    const folder = await json(await createFolder(call, "dir"));
    expect(
      (await json(await getFile(call, folder.id, "id,md5Checksum,size"))).md5Checksum,
    ).toBeUndefined();
  });

  it("gives the same md5Checksum in the answer of the write, of the read and of the listing", async () => {
    const { call } = setup();
    const written = await json(
      await createFile(call, "a.json", "same?", { fields: "id,md5Checksum" }),
    );
    const read = await json(await getFile(call, written.id));
    const listed = (await json(await list(call, { fields: "files(id,md5Checksum)" }))).files[0];
    expect(read.md5Checksum).toBe(written.md5Checksum);
    expect(listed.md5Checksum).toBe(written.md5Checksum);
  });

  it("rises `version` on every change, by more than one at a time (documented: versions are not consecutive)", async () => {
    const { call } = setup();
    const seen = [];
    const first = await json(await createFile(call, "a.json", "1", { fields: "id,version" }));
    seen.push(Number(first.version));
    for (let i = 0; i < 6; i++) {
      const r = await json(
        await call(
          "PATCH",
          `${API}/upload/drive/v3/files/${first.id}?uploadType=media&fields=version`,
          {
            body: `content ${i}`,
          },
        ),
      );
      seen.push(Number(r.version));
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]).toBeGreaterThan(seen[i - 1]);
    expect(seen.some((v, i) => i > 0 && v - seen[i - 1] > 1)).toBe(true);
  });

  it("keeps md5Checksum and raises version when identical bytes are written again, and on a rename (documented)", async () => {
    const { call } = setup();
    const a = await json(
      await createFile(call, "a.json", "same", { fields: "id,md5Checksum,version" }),
    );
    const again = await json(
      await call(
        "PATCH",
        `${API}/upload/drive/v3/files/${a.id}?uploadType=media&fields=md5Checksum,version`,
        { body: "same" },
      ),
    );
    expect(again.md5Checksum).toBe(a.md5Checksum);
    expect(Number(again.version)).toBeGreaterThan(Number(a.version));

    const renamed = await json(
      await call("PATCH", `${API}/drive/v3/files/${a.id}?fields=md5Checksum,version,name`, {
        body: JSON.stringify({ name: "b.json" }),
      }),
    );
    expect(renamed.name).toBe("b.json");
    expect(renamed.md5Checksum).toBe(a.md5Checksum);
    expect(Number(renamed.version)).toBeGreaterThan(Number(again.version));
  });

  it("stores a modifiedTime the caller gives, and answers it as RFC 3339 with milliseconds (documented)", async () => {
    const { call } = setup();
    const file = await json(
      await createFile(call, "a.json", "x", {
        fields: "id,modifiedTime",
        extra: { modifiedTime: "2020-02-03T04:05:06.789Z" },
      }),
    );
    expect(file.modifiedTime).toBe("2020-02-03T04:05:06.789Z");
  });

  it("sets modifiedTime to now when none is given, also on a rename (ASSUMED for the rename)", async () => {
    const { call, clock } = setup();
    const file = await json(await createFile(call, "a.json", "x", { fields: "id,modifiedTime" }));
    expect(file.modifiedTime).toBe(new Date(clock.t).toISOString());
    clock.t += 60_000;
    const renamed = await json(
      await call("PATCH", `${API}/drive/v3/files/${file.id}?fields=modifiedTime`, {
        body: JSON.stringify({ name: "b.json" }),
      }),
    );
    expect(renamed.modifiedTime).toBe(new Date(clock.t).toISOString());
  });
});

// ─── no unique names, no conditional write ───────────────────────────────────
describe("Drive: names and conditional writes", () => {
  it("allows two files and two folders with the same name in one folder (documented)", async () => {
    const { call } = setup();
    const a = await json(await createFile(call, "same.json", "one"));
    const b = await json(await createFile(call, "same.json", "two"));
    expect(a.id).not.toBe(b.id);
    const f1 = await json(await createFolder(call, "notes"));
    const f2 = await json(await createFolder(call, "notes"));
    expect(f1.id).not.toBe(f2.id);
    const found = await json(await list(call, { q: "name = 'same.json'" }));
    expect(found.files).toHaveLength(2);
  });

  it("ignores If-Match: a write with a wrong etag still succeeds (documented: Drive v3 has no conditional write)", async () => {
    const { call } = setup();
    const file = await json(await createFile(call, "a.json", "v1", { fields: "id" }));
    const response = await call(
      "PATCH",
      `${API}/upload/drive/v3/files/${file.id}?uploadType=media&fields=md5Checksum`,
      {
        headers: { "If-Match": '"definitely-not-the-etag"' },
        body: "v2",
      },
    );
    expect(response.status).toBe(200);
    expect((await json(response)).md5Checksum).toBe(createHash("md5").update("v2").digest("hex"));
  });

  it("compares names case-insensitively in a query, so the caller has to check (ASSUMED)", async () => {
    const { call } = setup();
    await createFile(call, "Notes.JSON");
    const found = await json(
      await list(call, { q: "name = 'notes.json'", fields: "files(id,name)" }),
    );
    expect(found.files.map((f) => f.name)).toEqual(["Notes.JSON"]);
  });
});

// ─── generated IDs ───────────────────────────────────────────────────────────
describe("Drive: chosen IDs", () => {
  it("creates a file under an ID from generateIds, and answers 409 when the same create is sent again (documented)", async () => {
    const { call } = setup();
    const { ids } = await json(
      await call("GET", `${API}/drive/v3/files/generateIds?count=2&space=appDataFolder`),
    );
    expect(ids).toHaveLength(2);
    const first = await createFile(call, "a.json", "x", { extra: { id: ids[0] } });
    expect((await json(first)).id).toBe(ids[0]);
    const retry = await createFile(call, "a.json", "x", { extra: { id: ids[0] } });
    expect(retry.status).toBe(409);
    expect((await list(call, { q: "name = 'a.json'" }).then(json)).files).toHaveLength(1);
  });

  it("refuses an ID that did not come from generateIds (documented)", async () => {
    const { call } = setup();
    expect((await createFile(call, "a.json", "x", { extra: { id: "my-own-id" } })).status).toBe(
      400,
    );
  });

  it("does not hand an ID out again after the file was deleted", async () => {
    const { call } = setup();
    const { ids } = await json(await call("GET", `${API}/drive/v3/files/generateIds?count=1`));
    await createFile(call, "a.json", "x", { extra: { id: ids[0] } });
    await call("DELETE", `${API}/drive/v3/files/${ids[0]}`);
    expect((await createFile(call, "a.json", "x", { extra: { id: ids[0] } })).status).toBe(409);
  });
});

// ─── listing ─────────────────────────────────────────────────────────────────
describe("Drive: listing", () => {
  it("refuses a listing of another space than appDataFolder with 403 insufficientScopes (SEEN 2026-11-26)", async () => {
    const { call } = setup();
    await createFile(call, "a.json");
    const plain = await call("GET", `${API}/drive/v3/files`);
    expect(plain.status).toBe(403);
    const body = await json(plain);
    expect(body.error.errors[0].reason).toBe("insufficientScopes");
    expect(body.error.message).toBe(
      "The granted scopes do not give access to all of the requested spaces.",
    );
  });

  it("lists the children of a folder with `'ID' in parents`, and the alias works (documented)", async () => {
    const { call } = setup();
    const dir = await json(await createFolder(call, "dir"));
    await createFile(call, "in.json", "x", { parent: dir.id });
    await createFile(call, "top.json");
    const inDir = await json(await list(call, { q: `'${dir.id}' in parents` }));
    expect(inDir.files.map((f) => f.name)).toEqual(["in.json"]);
    const top = await json(await list(call, { q: "'appDataFolder' in parents" }));
    expect(top.files.map((f) => f.name).sort()).toEqual(["dir", "top.json"]);
  });

  it("answers 404 to a listing below an ID that never existed, but an empty list below a deleted folder (SEEN 2026-11-26)", async () => {
    const { call, clock } = setup();
    const missing = await list(call, { q: "'nonexistent' in parents" });
    expect(missing.status).toBe(404);
    expect((await json(missing)).error.errors[0].reason).toBe("notFound");

    const dir = await json(await createFolder(call, "dir"));
    await call("DELETE", `${API}/drive/v3/files/${dir.id}`);
    clock.t += 5000;
    const afterwards = await list(call, { q: `'${dir.id}' in parents` });
    expect(afterwards.status).toBe(200);
    expect((await json(afterwards)).files).toEqual([]);
  });

  it("lists every file of the app data folder, folders and depth included, when there is no query (documented)", async () => {
    const { call } = setup();
    const dir = await json(await createFolder(call, "dir"));
    await createFile(call, "in.json", "x", { parent: dir.id });
    const all = await json(await list(call));
    expect(all.files.map((f) => f.name).sort()).toEqual(["dir", "in.json"]);
  });

  it("pages with an opaque token; every file comes exactly once (documented)", async () => {
    const { call, server } = setup();
    server.setPageSize(2);
    for (let i = 0; i < 5; i++) await createFile(call, `f${i}.json`);
    const seen = [];
    let token;
    let pages = 0;
    do {
      const page = await json(
        await list(call, {
          pageSize: "1000",
          fields: "nextPageToken,files(id,name)",
          ...(token ? { pageToken: token } : {}),
        }),
      );
      seen.push(...page.files.map((f) => f.name));
      token = page.nextPageToken;
      pages++;
    } while (token);
    expect(pages).toBe(3);
    expect(seen.sort()).toEqual(["f0.json", "f1.json", "f2.json", "f3.json", "f4.json"]);
  });

  it("defaults pageSize to 100, takes 1000, and refuses more with 400 (SEEN 2026-11-26)", async () => {
    const { call, server } = setup();
    for (let i = 0; i < 101; i++) server.seed(`/NoteBerg/f${i}.json`, "x");
    const first = await json(await list(call, { fields: "nextPageToken,files(id)" }));
    expect(first.files).toHaveLength(100);
    expect(first.nextPageToken).toBeTruthy();
    const all = await json(
      await list(call, { pageSize: "1000", fields: "nextPageToken,files(id)" }),
    );
    expect(all.files).toHaveLength(101);
    expect((await list(call, { pageSize: "5000" })).status).toBe(400);
  });

  it("refuses a page token that belongs to another query (documented)", async () => {
    const { call } = setup();
    for (let i = 0; i < 3; i++) await createFile(call, `f${i}.json`);
    const page = await json(await list(call, { pageSize: "1", fields: "nextPageToken,files(id)" }));
    const other = await list(call, {
      pageSize: "1",
      q: "name contains 'f'",
      pageToken: page.nextPageToken,
    });
    expect(other.status).toBe(400);
  });

  it("does not list in the order of creation unless an order is asked for (documented: no order promised)", async () => {
    const { call } = setup();
    const created = [];
    for (let i = 0; i < 12; i++) {
      const name = `f${String(i).padStart(2, "0")}.json`;
      created.push(name);
      await createFile(call, name);
    }
    const listed = (await json(await list(call, { fields: "files(name)" }))).files.map(
      (f) => f.name,
    );
    expect(listed.sort()).toEqual(created);
    const unordered = (await json(await list(call, { fields: "files(name)" }))).files.map(
      (f) => f.name,
    );
    expect(unordered).not.toEqual(created);
    const byName = (
      await json(await list(call, { orderBy: "name desc", fields: "files(name)" }))
    ).files.map((f) => f.name);
    expect(byName).toEqual([...created].reverse());
  });

  it("understands the escaping of a quote in a name, and refuses a malformed query with 400 invalid (SEEN 2026-11-26)", async () => {
    const { call } = setup();
    await createFile(call, "it's.json");
    const found = await json(
      await list(call, { q: "name = 'it\\'s.json'", fields: "files(name)" }),
    );
    expect(found.files.map((f) => f.name)).toEqual(["it's.json"]);
    const bad = await list(call, { q: "name = 'it's.json'" });
    expect(bad.status).toBe(400);
    expect((await json(bad)).error.errors[0].reason).toBe("invalid");
    // The real service accepts fullText (and answers nothing for it); the mock does not know it
    expect((await list(call, { q: "fullText contains 'x'" })).status).toBe(400);
  });

  it("filters on mimeType and trashed (documented)", async () => {
    const { call } = setup();
    const dir = await json(await createFolder(call, "dir"));
    const file = await json(await createFile(call, "a.json"));
    await call("PATCH", `${API}/drive/v3/files/${file.id}`, {
      body: JSON.stringify({ trashed: true }),
    });
    const folders = await json(
      await list(call, { q: `mimeType = '${FOLDER_MIME}' and trashed = false` }),
    );
    expect(folders.files.map((f) => f.id)).toEqual([dir.id]);
    const notTrashed = await json(await list(call, { q: "trashed = false" }));
    expect(notTrashed.files.map((f) => f.id)).toEqual([dir.id]);
    const trashed = await json(await list(call, { q: "trashed = true" }));
    expect(trashed.files.map((f) => f.id)).toEqual([file.id]);
  });
});

// ─── eventual consistency of the listing ─────────────────────────────────────
describe("Drive: the listing lags behind writes (documented: files.list is eventually consistent)", () => {
  it("does not list a new file at once, while a read by ID sees it", async () => {
    const { call, server, clock } = setup();
    server.setIndexLag(5000);
    const file = await json(await createFile(call, "a.json"));
    expect((await json(await list(call))).files).toEqual([]);
    expect((await getFile(call, file.id)).status).toBe(200);
    clock.t += 5000;
    expect((await json(await list(call))).files.map((f) => f.id)).toEqual([file.id]);
  });

  it("still lists a deleted file for a while, while a read by ID is a 404", async () => {
    const { call, server, clock } = setup();
    const file = await json(await createFile(call, "a.json"));
    server.setIndexLag(5000);
    await call("DELETE", `${API}/drive/v3/files/${file.id}`);
    expect((await json(await list(call))).files.map((f) => f.id)).toEqual([file.id]);
    expect((await getFile(call, file.id)).status).toBe(404);
    clock.t += 5000;
    expect((await json(await list(call))).files).toEqual([]);
  });

  it("lists a changed file with its old name and checksum for a while", async () => {
    const { call, server, clock } = setup();
    const file = await json(await createFile(call, "old.json", "one"));
    server.setIndexLag(5000);
    await call("PATCH", `${API}/drive/v3/files/${file.id}`, {
      body: JSON.stringify({ name: "new.json" }),
    });
    await call("PATCH", `${API}/upload/drive/v3/files/${file.id}?uploadType=media`, {
      body: "two",
    });
    const stale = (await json(await list(call, { fields: "files(name,md5Checksum)" }))).files[0];
    expect(stale.name).toBe("old.json");
    expect(stale.md5Checksum).toBe(createHash("md5").update("one").digest("hex"));
    clock.t += 5000;
    const fresh = (await json(await list(call, { fields: "files(name,md5Checksum)" }))).files[0];
    expect(fresh.name).toBe("new.json");
    expect(fresh.md5Checksum).toBe(createHash("md5").update("two").digest("hex"));
  });

  it("is immediate when there is no lag", async () => {
    const { call } = setup();
    await createFile(call, "a.json");
    expect((await json(await list(call))).files).toHaveLength(1);
  });
});

// ─── content ─────────────────────────────────────────────────────────────────
describe("Drive: content", () => {
  it("round-trips bytes above 127 through multipart upload and alt=media (documented)", async () => {
    const { call } = setup();
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const file = await json(await createFile(call, "bin", bytes));
    const download = await call("GET", `${API}/drive/v3/files/${file.id}?alt=media`);
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes);
  });

  it("keeps CRLF and a boundary-like text (of another boundary) inside the content", async () => {
    const { call } = setup();
    const content = "line\r\n--other\r\nnot a boundary?\r\n";
    const file = await json(await createFile(call, "t.txt", content));
    const download = await call("GET", `${API}/drive/v3/files/${file.id}?alt=media`);
    expect(await download.text()).toBe(content);
  });

  it("answers a range request with 206 (documented)", async () => {
    const { call } = setup();
    const file = await json(await createFile(call, "t.txt", "0123456789"));
    const part = await call("GET", `${API}/drive/v3/files/${file.id}?alt=media`, {
      headers: { Range: "bytes=2-4" },
    });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("234");
  });

  it("refuses to download a folder with 403 fileNotDownloadable (documented)", async () => {
    const { call } = setup();
    const dir = await json(await createFolder(call, "dir"));
    const response = await call("GET", `${API}/drive/v3/files/${dir.id}?alt=media`);
    expect(response.status).toBe(403);
    expect((await json(response)).error.errors[0].reason).toBe("fileNotDownloadable");
  });

  it("answers a malformed multipart body with 400", async () => {
    const { call } = setup();
    const response = await call("POST", `${API}/upload/drive/v3/files?uploadType=multipart`, {
      headers: { "Content-Type": "multipart/related; boundary=b" },
      body: "garbage",
    });
    expect(response.status).toBe(400);
  });

  it("answers 400 without uploadType on the upload address (documented)", async () => {
    const { call } = setup();
    expect((await call("POST", `${API}/upload/drive/v3/files`, { body: "x" })).status).toBe(400);
  });
});

describe("Drive: deleting", () => {
  it("answers 204, and deleting a folder deletes its contents a moment LATER: right after, they are still there (SEEN 2026-11-26)", async () => {
    const { call, server, clock } = setup();
    const dir = await json(await createFolder(call, "dir"));
    const sub = await json(await createFolder(call, "sub", dir.id));
    const file = await json(await createFile(call, "a.json", "x", { parent: sub.id }));
    expect((await call("DELETE", `${API}/drive/v3/files/${dir.id}`)).status).toBe(204);
    expect((await getFile(call, dir.id)).status).toBe(404);

    // right after: still there, and still counted against the quota
    expect((await json(await getFile(call, sub.id))).trashed).toBe(false);
    expect((await getFile(call, file.id)).status).toBe(200);
    expect(server.orphans().map((n) => n.id)).toEqual([sub.id]);
    const about = () => call("GET", `${API}/drive/v3/about?fields=storageQuota`).then(json);
    expect((await about()).storageQuota.usage).toBe("1");

    // a moment later: gone, at any depth
    clock.t += 3000;
    for (const id of [sub.id, file.id]) expect((await getFile(call, id)).status).toBe(404);
    expect(server.orphans()).toEqual([]);
    expect((await about()).storageQuota.usage).toBe("0");
  });

  it("can be told how long the contents of a deleted folder live on", async () => {
    const { call, server, clock } = setup();
    server.setCascadeDelay(60_000);
    const dir = await json(await createFolder(call, "dir"));
    const file = await json(await createFile(call, "a.json", "x", { parent: dir.id }));
    await call("DELETE", `${API}/drive/v3/files/${dir.id}`);
    clock.t += 59_000;
    expect((await getFile(call, file.id)).status).toBe(200);
    clock.t += 2000;
    expect((await getFile(call, file.id)).status).toBe(404);
  });

  it("lists the contents of a deleted folder, with the old parent, until they are deleted (ASSUMED); then not (SEEN 2026-11-26)", async () => {
    const { call, clock } = setup();
    const dir = await json(await createFolder(call, "dir"));
    const file = await json(await createFile(call, "a.json", "x", { parent: dir.id }));
    await call("DELETE", `${API}/drive/v3/files/${dir.id}`);
    const during = await json(await list(call, { fields: "files(id,parents)" }));
    expect(during.files).toEqual([{ id: file.id, parents: [dir.id] }]);
    clock.t += 3000;
    expect((await json(await list(call, { fields: "files(id,parents)" }))).files).toEqual([]);
  });

  it("answers 404 for a file that is already gone (documented)", async () => {
    const { call } = setup();
    const file = await json(await createFile(call, "a.json"));
    await call("DELETE", `${API}/drive/v3/files/${file.id}`);
    expect((await call("DELETE", `${API}/drive/v3/files/${file.id}`)).status).toBe(404);
  });
});

describe("Drive: moving", () => {
  it("moves a file with addParents and removeParents, and refuses a move of a folder into itself (documented)", async () => {
    const { call } = setup();
    const a = await json(await createFolder(call, "a"));
    const b = await json(await createFolder(call, "b", a.id));
    const file = await json(await createFile(call, "f.json", "x", { parent: a.id }));
    const moved = await json(
      await call(
        "PATCH",
        `${API}/drive/v3/files/${file.id}?addParents=${b.id}&removeParents=${a.id}&fields=parents`,
        {
          body: "{}",
        },
      ),
    );
    expect(moved.parents).toEqual([b.id]);
    const loop = await call(
      "PATCH",
      `${API}/drive/v3/files/${a.id}?addParents=${b.id}&removeParents=appDataFolder`,
      {
        body: "{}",
      },
    );
    expect(loop.status).toBe(403);
  });
});

// ─── resumable uploads ───────────────────────────────────────────────────────
describe("Drive: resumable uploads", () => {
  const KIB256 = 262_144;
  async function start(call, meta, total) {
    return call(
      "POST",
      `${API}/upload/drive/v3/files?uploadType=resumable&fields=id,name,md5Checksum,size`,
      {
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(total),
        },
        body: JSON.stringify(meta),
      },
    );
  }
  const put = (server, location, range, body) =>
    server.handle(location, { method: "PUT", headers: { "Content-Range": range }, body });

  it("answers a session URI in Location, takes chunks with 308 and Range, and finishes with the file (documented)", async () => {
    const { call, server } = setup();
    const chunk1 = new Uint8Array(KIB256).fill(7);
    const chunk2 = new Uint8Array(1000).fill(9);
    const total = chunk1.length + chunk2.length;
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, total);
    expect(init.status).toBe(200);
    const location = init.headers.get("Location");
    expect(location).toContain("upload_id=");

    const first = await put(server, location, `bytes 0-${KIB256 - 1}/${total}`, chunk1);
    expect(first.status).toBe(308);
    expect(first.ok).toBe(false);
    expect(first.headers.get("Range")).toBe(`bytes=0-${KIB256 - 1}`);

    const last = await put(server, location, `bytes ${KIB256}-${total - 1}/${total}`, chunk2);
    expect(last.status).toBe(200);
    const file = await json(last);
    const all = new Uint8Array(total);
    all.set(chunk1);
    all.set(chunk2, KIB256);
    expect(file.md5Checksum).toBe(createHash("md5").update(all).digest("hex"));
    expect(file.size).toBe(String(total));
  });

  it("needs no access token on the session URI (documented: the URI is the authorisation)", async () => {
    const { call, server, clock } = setup();
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, 10);
    clock.t += 7200 * 1000; // the access token is long expired
    const done = await put(
      server,
      init.headers.get("Location"),
      "bytes 0-9/10",
      new Uint8Array(10),
    );
    expect(done.status).toBe(200);
  });

  it("answers a status query with 308 and the Range received so far (documented)", async () => {
    const { call, server } = setup();
    const total = KIB256 * 2;
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, total);
    const location = init.headers.get("Location");
    const none = await put(server, location, `bytes */${total}`, undefined);
    expect(none.status).toBe(308);
    expect(none.headers.get("Range")).toBeNull();
    await put(server, location, `bytes 0-${KIB256 - 1}/${total}`, new Uint8Array(KIB256));
    const some = await put(server, location, `bytes */${total}`, undefined);
    expect(some.headers.get("Range")).toBe(`bytes=0-${KIB256 - 1}`);
  });

  it("refuses a chunk that is not a multiple of 256 KiB unless it is the last (documented)", async () => {
    const { call, server } = setup();
    const total = KIB256 * 2;
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, total);
    const response = await put(
      server,
      init.headers.get("Location"),
      `bytes 0-99999/${total}`,
      new Uint8Array(100_000),
    );
    expect(response.status).toBe(400);
  });

  it("answers a chunk that starts beyond what was received with 503 and a plain-text reason (SEEN 2026-11-26)", async () => {
    const { call, server } = setup();
    const total = KIB256 * 2;
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, total);
    const response = await put(
      server,
      init.headers.get("Location"),
      `bytes ${KIB256}-${total - 1}/${total}`,
      new Uint8Array(KIB256),
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("exceeds already uploaded size of 0 byte(s)");
  });

  it("ruins the session of a chunk that is too small: it answers the same 400 to everything after (SEEN 2026-11-26)", async () => {
    const { call, server } = setup();
    const total = KIB256 * 2 + 10;
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, total);
    const location = init.headers.get("Location");
    const small = await put(server, location, `bytes 0-99999/${total}`, new Uint8Array(100_000));
    expect(small.status).toBe(400);
    expect(await small.text()).toContain("required to be equal or greater than 262144");
    // a good chunk and a status query meet the same refusal
    const good = await put(
      server,
      location,
      `bytes 0-${KIB256 - 1}/${total}`,
      new Uint8Array(KIB256),
    );
    expect(good.status).toBe(400);
    expect((await put(server, location, `bytes */${total}`, undefined)).status).toBe(400);
  });

  it("creates the file only when the last chunk arrived", async () => {
    const { call, server } = setup();
    const total = KIB256 * 2;
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, total);
    await put(
      server,
      init.headers.get("Location"),
      `bytes 0-${KIB256 - 1}/${total}`,
      new Uint8Array(KIB256),
    );
    expect((await json(await list(call))).files).toEqual([]);
  });

  it("replaces the content of an existing file through PATCH (documented)", async () => {
    const { call, server } = setup();
    const file = await json(await createFile(call, "a.bin", "old"));
    const init = await call(
      "PATCH",
      `${API}/upload/drive/v3/files/${file.id}?uploadType=resumable&fields=id,md5Checksum`,
      {
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: "{}",
      },
    );
    const done = await put(
      server,
      init.headers.get("Location"),
      "bytes 0-2/3",
      encoder.encode("new"),
    );
    expect((await json(done)).md5Checksum).toBe(createHash("md5").update("new").digest("hex"));
    expect((await json(await list(call))).files).toHaveLength(1);
  });

  it("forgets a session after a week with 404 (documented)", async () => {
    const { call, server, clock } = setup();
    const init = await start(call, { name: "big.bin", parents: ["appDataFolder"] }, 10);
    clock.t += 7 * 24 * 3600 * 1000 + 1;
    const late = await put(
      server,
      init.headers.get("Location"),
      "bytes 0-9/10",
      new Uint8Array(10),
    );
    expect(late.status).toBe(404);
  });
});

// ─── quota, rate limits and faults ───────────────────────────────────────────
describe("Drive: limits and faults", () => {
  it("answers 403 storageQuotaExceeded when the content does not fit (documented)", async () => {
    const { call, server } = setup();
    server.setQuota(10);
    expect((await createFile(call, "small", "12345")).status).toBe(200);
    const big = await createFile(call, "big", "1234567890");
    expect(big.status).toBe(403);
    expect((await json(big)).error.errors[0].reason).toBe("storageQuotaExceeded");
  });

  it("answers 403 userRateLimitExceeded above the rate, and recovers after a second (documented)", async () => {
    const { call, server, clock } = setup();
    server.setRateLimit({ perSecond: 2 });
    expect((await getFile(call, "appDataFolder")).status).toBe(200);
    expect((await getFile(call, "appDataFolder")).status).toBe(200);
    const limited = await getFile(call, "appDataFolder");
    expect(limited.status).toBe(403);
    expect((await json(limited)).error.errors[0].reason).toBe("userRateLimitExceeded");
    clock.t += 1000;
    expect((await getFile(call, "appDataFolder")).status).toBe(200);
  });

  it("injects a 5xx as backendError, a 429 as rateLimitExceeded with Retry-After, and a lost connection", async () => {
    const { call, server } = setup();
    server.failNext({ status: 503 });
    const down = await getFile(call, "appDataFolder");
    expect(down.status).toBe(503);
    expect((await json(down)).error.errors[0].reason).toBe("backendError");

    server.failNext({ status: 429, retryAfter: 7 });
    const slow = await getFile(call, "appDataFolder");
    expect(slow.status).toBe(429);
    expect(slow.headers.get("Retry-After")).toBe("7");
    expect((await json(slow)).error.errors[0].reason).toBe("rateLimitExceeded");

    server.failNext({ throws: true });
    await expect(getFile(call, "appDataFolder")).rejects.toThrow("Network error");
    expect((await getFile(call, "appDataFolder")).status).toBe(200); // a failNext is used up
  });

  it("can fail one kind of request only", async () => {
    const { call, server } = setup();
    server.failEvery({ method: "DELETE", status: 500 });
    const file = await json(await createFile(call, "a.json"));
    expect((await call("DELETE", `${API}/drive/v3/files/${file.id}`)).status).toBe(500);
    expect((await getFile(call, file.id)).status).toBe(200);
  });
});

// ─── OAuth ───────────────────────────────────────────────────────────────────
describe("Google OAuth", () => {
  const desktop = DEFAULT_CLIENTS.desktop;
  const android = DEFAULT_CLIENTS.android;
  const LOOPBACK = "http://127.0.0.1:53682/";
  const ANDROID_REDIRECT =
    "com.googleusercontent.apps.322315681991-c66l5jmofqcaciabebinm0t3d2h73o0b:/oauth2redirect";

  async function authorizeUrl({
    client = desktop,
    redirect = LOOPBACK,
    verifier = "v".repeat(60),
    scope = `${SCOPE_APPDATA} openid email`,
    extra = {},
  } = {}) {
    return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: client.id,
      redirect_uri: redirect,
      response_type: "code",
      scope,
      code_challenge: await sha256b64url(verifier),
      code_challenge_method: "S256",
      state: "st",
      access_type: "offline",
      prompt: "consent",
      ...extra,
    })}`;
  }
  const form = (server, params) =>
    server.handle(TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
  async function signIn(
    server,
    { client = desktop, redirect = LOOPBACK, verifier = "v".repeat(60), ...rest } = {},
  ) {
    const { redirectUrl } = server.authorize(
      await authorizeUrl({ client, redirect, verifier, ...rest }),
    );
    const code = new URL(redirectUrl).searchParams.get("code");
    return form(server, {
      grant_type: "authorization_code",
      client_id: client.id,
      ...(client.secret ? { client_secret: client.secret } : {}),
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    });
  }

  it("redirects a Desktop client to a loopback address with code, state and the granted scope (documented)", async () => {
    const { server } = setup();
    const { redirectUrl } = server.authorize(await authorizeUrl());
    const url = new URL(redirectUrl);
    expect(url.origin).toBe("http://127.0.0.1:53682");
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("code")).toBeTruthy();
    expect(url.searchParams.get("scope")).toContain(SCOPE_APPDATA);
  });

  it("takes any loopback port and localhost, and no other host, for a Desktop client (documented)", async () => {
    const { server } = setup();
    expect(
      server.authorize(await authorizeUrl({ redirect: "http://localhost:9/cb" })).redirectUrl,
    ).toBeTruthy();
    expect(
      server.authorize(await authorizeUrl({ redirect: "http://example.com:9/" })).error,
    ).toMatch(/redirect_uri_mismatch/);
    expect(server.authorize(await authorizeUrl({ redirect: "http://127.0.0.1/" })).error).toMatch(
      /redirect_uri_mismatch/,
    );
  });

  it("takes the reverse-client-ID scheme for the Android client, and not a loopback (ASSUMED for the scheme)", async () => {
    const { server } = setup();
    const ok = server.authorize(
      await authorizeUrl({ client: android, redirect: ANDROID_REDIRECT }),
    );
    expect(ok.redirectUrl.startsWith("com.googleusercontent.apps.")).toBe(true);
    expect(
      server.authorize(await authorizeUrl({ client: android, redirect: LOOPBACK })).error,
    ).toMatch(/redirect_uri_mismatch/);
    expect(
      server.authorize(
        await authorizeUrl({ client: android, redirect: "eu.noteberg.app://oauth/google" }),
      ).error,
    ).toMatch(/redirect_uri_mismatch/);
  });

  it("requires the client secret of a Desktop client at the token endpoint, and none for Android (documented)", async () => {
    const { server } = setup();
    const { redirectUrl } = server.authorize(await authorizeUrl());
    const code = new URL(redirectUrl).searchParams.get("code");
    const params = {
      grant_type: "authorization_code",
      client_id: desktop.id,
      code,
      redirect_uri: LOOPBACK,
      code_verifier: "v".repeat(60),
    };
    const missing = await form(server, params);
    expect(missing.status).toBe(400);
    expect((await json(missing)).error_description).toBe("client_secret is missing.");

    const wrong = await form(server, { ...params, client_secret: "nope" });
    expect(wrong.status).toBe(401);

    expect((await signIn(server, { client: android, redirect: ANDROID_REDIRECT })).status).toBe(
      200,
    );
  });

  it("exchanges the code once, for access token, refresh token, scope and id_token (documented)", async () => {
    const { server } = setup();
    const response = await signIn(server);
    expect(response.status).toBe(200);
    const tokens = await json(response);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBe(3599);
    expect(tokens.refresh_token).toMatch(/^1\/\//);
    expect(tokens.scope).toContain(SCOPE_APPDATA);
    const claims = JSON.parse(
      atob(tokens.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")),
    );
    expect(claims.email).toBe("test.user@gmail.com");
    expect(claims.aud).toBe(desktop.id);
  });

  it("refuses a used code, a wrong verifier and a different redirect_uri with invalid_grant (documented)", async () => {
    const { server } = setup();
    const url = await authorizeUrl();
    const code = () => new URL(server.authorize(url).redirectUrl).searchParams.get("code");
    const base = {
      grant_type: "authorization_code",
      client_id: desktop.id,
      client_secret: desktop.secret,
      redirect_uri: LOOPBACK,
      code_verifier: "v".repeat(60),
    };

    const c1 = code();
    expect((await form(server, { ...base, code: c1 })).status).toBe(200);
    const again = await form(server, { ...base, code: c1 });
    expect(again.status).toBe(400);
    expect((await json(again)).error).toBe("invalid_grant");

    const wrongVerifier = await form(server, {
      ...base,
      code: code(),
      code_verifier: "w".repeat(60),
    });
    expect((await json(wrongVerifier)).error_description).toBe("Invalid code verifier.");

    const otherRedirect = await form(server, {
      ...base,
      code: code(),
      redirect_uri: "http://127.0.0.1:1/",
    });
    expect(otherRedirect.status).toBe(400);
  });

  it("refuses a code that was not redeemed within ten minutes", async () => {
    const { server, clock } = setup();
    const { redirectUrl } = server.authorize(await authorizeUrl());
    clock.t += 11 * 60 * 1000;
    const r = await form(server, {
      grant_type: "authorization_code",
      client_id: desktop.id,
      client_secret: desktop.secret,
      code: new URL(redirectUrl).searchParams.get("code"),
      redirect_uri: LOOPBACK,
      code_verifier: "v".repeat(60),
    });
    expect(r.status).toBe(400);
  });

  it("issues a refresh token only with access_type=offline and consent, or at the first grant (documented)", async () => {
    const server = new MockDriveServer(); // nobody has signed in with this client yet
    const first = await json(await signIn(server, { extra: { prompt: "select_account" } }));
    expect(first.refresh_token).toBeDefined(); // the very first grant of this client

    const again = await json(await signIn(server, { extra: { prompt: "select_account" } }));
    expect(again.refresh_token).toBeUndefined();

    const consent = await json(await signIn(server, { extra: { prompt: "consent" } }));
    expect(consent.refresh_token).toBeDefined();

    const online = await json(
      await signIn(server, { extra: { prompt: "consent", access_type: "online" } }),
    );
    expect(online.refresh_token).toBeUndefined();
  });

  it("refreshes without rotating: the same refresh token keeps working, and none comes back (documented)", async () => {
    const { server, call } = setup();
    const tokens = await json(await signIn(server));
    const refresh = () =>
      form(server, {
        grant_type: "refresh_token",
        client_id: desktop.id,
        client_secret: desktop.secret,
        refresh_token: tokens.refresh_token,
      });
    const first = await json(await refresh());
    const second = await json(await refresh());
    expect(first.refresh_token).toBeUndefined();
    expect(first.access_token).not.toBe(second.access_token);
    expect(
      (await call("GET", `${API}/drive/v3/about?fields=user`, { token: second.access_token }))
        .status,
    ).toBe(200);
  });

  it("lets a refresh token of a Testing app die after 7 days, and a production one live on (documented)", async () => {
    const testing = setup();
    const t = await json(await signIn(testing.server));
    expect(t.refresh_token_expires_in).toBeGreaterThan(0);
    testing.clock.t += 7 * 24 * 3600 * 1000 + 1000;
    const dead = await form(testing.server, {
      grant_type: "refresh_token",
      client_id: desktop.id,
      client_secret: desktop.secret,
      refresh_token: t.refresh_token,
    });
    expect(dead.status).toBe(400);
    expect((await json(dead)).error).toBe("invalid_grant");

    const prod = setup({ publishing: "production" });
    const p = await json(await signIn(prod.server));
    expect(p.refresh_token_expires_in).toBeUndefined();
    prod.clock.t += 365 * 24 * 3600 * 1000;
    const alive = await form(prod.server, {
      grant_type: "refresh_token",
      client_id: desktop.id,
      client_secret: desktop.secret,
      refresh_token: p.refresh_token,
    });
    expect(alive.status).toBe(200);
  });

  it("refuses to refresh after the user withdrew access, with invalid_grant (documented)", async () => {
    const { server } = setup();
    const tokens = await json(await signIn(server));
    server.revokeGrants();
    const response = await form(server, {
      grant_type: "refresh_token",
      client_id: desktop.id,
      client_secret: desktop.secret,
      refresh_token: tokens.refresh_token,
    });
    expect(response.status).toBe(400);
    expect((await json(response)).error_description).toBe("Token has been expired or revoked.");
  });

  it("silently stops the oldest refresh token once a client has 100 of them (documented)", async () => {
    const { server } = setup();
    const first = server.issueTokens({ clientId: desktop.id });
    for (let i = 0; i < 100; i++) server.issueTokens({ clientId: desktop.id });
    const response = await form(server, {
      grant_type: "refresh_token",
      client_id: desktop.id,
      client_secret: desktop.secret,
      refresh_token: first.refresh_token,
    });
    expect(response.status).toBe(400);
  });

  it("answers the scopes the user kept when they unticked one, and the Drive calls then fail (documented: granular consent)", async () => {
    const { server, call } = setup();
    server.grantOnly(["openid", "email"]);
    const tokens = await json(await signIn(server));
    expect(tokens.scope).not.toContain("drive.appdata");
    expect(
      (
        await list(call, {}).then(() =>
          call("GET", `${API}/drive/v3/files?spaces=appDataFolder`, { token: tokens.access_token }),
        )
      ).status,
    ).toBe(403);
  });

  it("redirects with error=access_denied when the user declines (documented)", async () => {
    const { server } = setup();
    server.declineNextConsent();
    const { redirectUrl } = server.authorize(await authorizeUrl());
    const url = new URL(redirectUrl);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("code")).toBeNull();
  });

  it("shows an error page to an account that is not a test user while the app is in Testing (documented)", async () => {
    const { server } = setup();
    expect(server.authorize(await authorizeUrl(), { as: "someone.else@gmail.com" }).error).toMatch(
      /access_denied/,
    );
    const prod = setup({ publishing: "production" });
    expect(
      prod.server.authorize(await authorizeUrl(), { as: "someone.else@gmail.com" }).redirectUrl,
    ).toBeTruthy();
  });

  it("refuses an unknown client and an unknown scope (documented)", async () => {
    const { server } = setup();
    expect(
      server.authorize((await authorizeUrl()).replace(desktop.id, "x.apps.googleusercontent.com"))
        .error,
    ).toMatch(/invalid_client/);
    const { redirectUrl } = server.authorize(
      await authorizeUrl({ scope: "https://www.googleapis.com/auth/drive" }),
    );
    expect(new URL(redirectUrl).searchParams.get("error")).toBe("invalid_scope");
  });

  it("answers the account on the userinfo endpoint according to the scopes (documented)", async () => {
    const { server } = setup();
    const { access_token } = server.issueTokens({ scopes: [SCOPE_APPDATA, "openid", "email"] });
    const info = await json(
      await server.handle("https://openidconnect.googleapis.com/v1/userinfo", {
        method: "GET",
        headers: { Authorization: `Bearer ${access_token}` },
      }),
    );
    expect(info.email).toBe("test.user@gmail.com");
    expect(info.name).toBeUndefined(); // no profile scope
  });
});

// ─── the inspection side ─────────────────────────────────────────────────────
describe("Drive mock: what a story looks at", () => {
  it("seeds by engine path, creating the folders, and reads them back", () => {
    const { server } = setup();
    server.seedNotebook("nb1", { title: "T" }).seedNote("nb1", { id: "n1", text: "hi" });
    expect(server.has("/NoteBerg/notebooks/nb1/notes")).toBe(true);
    expect(JSON.parse(server.files.get("/NoteBerg/notebooks/nb1/notes/n1.json").content).text).toBe(
      "hi",
    );
    expect(server.files.get("/NoteBerg/notebooks/nb1/_notebook.json").etag).toMatch(
      /^[0-9a-f]{32}$/,
    );
    expect(server.bytesOf("/NoteBerg/missing")).toBeNull();
  });

  it("resolves a path with duplicates to the oldest one, and can create the duplicate a second device would", async () => {
    const { server, clock } = setup();
    server.seed("/NoteBerg/a/x.json", "first");
    clock.t += 10;
    const dupId = server.injectDuplicate("/NoteBerg/a/x.json", "second");
    expect(server.countNamed("/NoteBerg/a/x.json")).toBe(2);
    expect(server.idOf("/NoteBerg/a/x.json")).not.toBe(dupId);
    expect(server.files.get("/NoteBerg/a/x.json").content).toBe("first");
  });

  it("breaks a tie of creation time by ID, so that every device picks the same one", () => {
    const { server } = setup(); // a frozen clock: both have the same createdTime
    server.seed("/NoteBerg/x.json", "first");
    server.injectDuplicate("/NoteBerg/x.json", "second");
    const ids = [...server.nodes.values()]
      .filter((n) => n.name === "x.json")
      .map((n) => n.id)
      .sort();
    expect(server.idOf("/NoteBerg/x.json")).toBe(ids[0]);
  });

  it("deletes through the inspection API like a user deleting in another place", async () => {
    const { server, call } = setup();
    server.seed("/NoteBerg/a/x.json", "1");
    server.files.delete("/NoteBerg/a");
    expect(server.has("/NoteBerg/a/x.json")).toBe(false); // nothing leads to it any more
    expect(server.orphans()).toHaveLength(1); // but it is still there, for a moment, as on the real service
    const top = await json(await list(call, { q: "'appDataFolder' in parents" }));
    expect(top.files).toEqual([]);
  });
});

describe("wireDriveServer (the Tauri HTTP plugin)", () => {
  it("adds the webview's Origin unless the caller passes an empty one, which removes it", async () => {
    const { server } = setup();
    const fetchMock = vi.fn();
    wireDriveServer(fetchMock, server);
    await fetchMock(`${API}/drive/v3/about?fields=user`, { headers: {} });
    await fetchMock(`${API}/drive/v3/about?fields=user`, { headers: { Origin: "" } });
    expect(server.requests.at(-2).headers.origin).toBe("http://tauri.localhost");
    expect(server.requests.at(-1).headers.origin).toBeUndefined();
  });
});
