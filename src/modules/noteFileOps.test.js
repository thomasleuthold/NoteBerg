/**
 * src/modules/noteFileOps.test.js
 * The etag a save sends back as If-Match must be the file's real one, whatever
 * a web server in front of Nextcloud appended to it for a compressed body.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { bareEtag, writeNote } from "./noteFileOps.js";

const NOTE_URL = "https://cloud.test/remote.php/dav/files/u/NoteBerg/notebooks/nb-a/notes/n1.json";

/** A server holding one note file with etag "abc"; GET answers with `getEtag`. */
function stubServer(getEtag) {
  const puts = [];
  vi.stubGlobal("fetch", async (_url, options = {}) => {
    if (options.method === "PUT") {
      const ifMatch = options.headers["If-Match"];
      puts.push(ifMatch);
      const ok = ifMatch === '"abc"';
      return {
        ok,
        status: ok ? 204 : 412,
        headers: { get: (n) => (ok && n.toLowerCase() === "etag" ? '"def"' : null) },
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (n) => (n.toLowerCase() === "etag" ? getEtag : null) },
      text: async () => JSON.stringify({ id: "n1", notebookId: "nb-a", title: "Old", version: 1 }),
    };
  });
  return puts;
}

const save = () =>
  writeNote({
    url: NOTE_URL,
    headers: {},
    id: "n1",
    notebookId: "nb-a",
    shared: false,
    updates: { title: "New" },
    known: undefined,
    uid: null,
    maxAttempts: 3,
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("etags of compressed responses (note-file operations)", () => {
  it("sends the bare etag as If-Match when the GET etag carries a -gzip suffix", async () => {
    // Apache's mod_deflate
    const puts = stubServer('"abc-gzip"');
    const result = await save();
    expect(result.status).toBe("ok");
    expect(puts).toEqual(['"abc"']);
  });

  it("sends the bare etag as If-Match when the GET etag carries a -zstd suffix", async () => {
    // Caddy's `encode`, the reverse proxy inside Nextcloud AIO
    const puts = stubServer('"abc-zstd"');
    const result = await save();
    expect(result.status).toBe("ok");
    expect(result.etag).toBe("def");
    expect(puts).toEqual(['"abc"']);
  });

  it("sends the bare etag as If-Match when the -zstd etag is a weak one", async () => {
    const puts = stubServer('W/"abc-zstd"');
    const result = await save();
    expect(result.status).toBe("ok");
    expect(puts).toEqual(['"abc"']);
  });

  it("strips quotes, the weak marker and compression suffixes", () => {
    expect(bareEtag('"abc"')).toBe("abc");
    expect(bareEtag('W/"abc"')).toBe("abc");
    expect(bareEtag('"abc-gzip"')).toBe("abc");
    expect(bareEtag('"abc-br"')).toBe("abc");
    expect(bareEtag('"abc-deflate"')).toBe("abc");
    expect(bareEtag('"abc-zstd"')).toBe("abc");
    expect(bareEtag(null)).toBeUndefined();
  });
});
