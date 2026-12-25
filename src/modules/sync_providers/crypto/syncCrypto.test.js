/**
 * Encryption of what goes to a provider that must not read it (OneDrive).
 *
 * The format is specified in syncCrypto.js. Two tests here rebuild the expected
 * result from the specification with Node's own crypto, so the implementation
 * (WebCrypto) is not checked against itself.
 */
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CryptoError,
  createKeyCheck,
  DEFAULT_ITERATIONS,
  decryptBlob,
  decryptBytes,
  deriveKey,
  encryptBlob,
  encryptBytes,
  exportKey,
  importKey,
  keyMatchesKeyCheck,
  syncPathContext,
  verifyPassphrase,
} from "./syncCrypto.js";

const ITER = 1000; // the default is slow on purpose; tests use less

const bytesOf = (n, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 256);
const text = (s) => new TextEncoder().encode(s);
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function keyFrom(passphrase = "correct horse", salt = bytesOf(16)) {
  return deriveKey(passphrase, salt, ITER);
}

async function expectCryptoError(promise, code) {
  let error = null;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error, "expected a CryptoError").toBeInstanceOf(CryptoError);
  if (code) expect(error.code).toBe(code);
}

describe("the key", () => {
  it("is PBKDF2-HMAC-SHA256 of the passphrase and salt, 256 bits (checked with Node's crypto)", async () => {
    const salt = bytesOf(16, 3);
    const key = await deriveKey("pass phrase äöü", salt, ITER);
    const expected = pbkdf2Sync(
      Buffer.from("pass phrase äöü", "utf8"),
      Buffer.from(salt),
      ITER,
      32,
      "sha256",
    );
    expect(Array.from(unb64(await exportKey(key)))).toEqual(Array.from(expected));
  });

  it("differs for another passphrase, another salt, other iterations", async () => {
    const a = await exportKey(await deriveKey("one", bytesOf(16), ITER));
    expect(a).toBe(await exportKey(await deriveKey("one", bytesOf(16), ITER)));
    expect(a).not.toBe(await exportKey(await deriveKey("two", bytesOf(16), ITER)));
    expect(a).not.toBe(await exportKey(await deriveKey("one", bytesOf(16, 9), ITER)));
    expect(a).not.toBe(await exportKey(await deriveKey("one", bytesOf(16), ITER + 1)));
  });

  it("makes at least 600,000 PBKDF2 rounds by default (OWASP 2023)", () => {
    expect(DEFAULT_ITERATIONS).toBeGreaterThanOrEqual(600_000);
  });

  it("can be exported and imported again, and then decrypts what it encrypted", async () => {
    const key = await keyFrom();
    const again = await importKey(await exportKey(key));
    const sealed = await encryptBytes(key, text("hello"));
    expect(new TextDecoder().decode(await decryptBytes(again, sealed))).toBe("hello");
  });
});

describe("the format", () => {
  /** The format, rebuilt from the specification with Node's crypto */
  async function expectSpecFormat(context) {
    const key = await keyFrom();
    const raw = unb64(await exportKey(key));
    const prefix = bytesOf(8, 99);
    const plain = bytesOf(2 * 40 + 13); // 3 chunks of at most 40 bytes
    const chunkSize = 40;
    const contextBytes = Buffer.from(context ?? "", "utf8");

    const header = Buffer.alloc(16);
    header.write("NBE1", 0, "ascii");
    header.writeUInt32BE(chunkSize, 4);
    Buffer.from(prefix).copy(header, 8);
    const expected = [header];
    const chunks = Math.ceil(plain.length / chunkSize);
    for (let i = 0; i < chunks; i++) {
      const iv = Buffer.alloc(12);
      Buffer.from(prefix).copy(iv, 0);
      iv.writeUInt32BE(i, 8);
      const aad = Buffer.alloc(21);
      header.copy(aad, 0);
      aad.writeUInt32BE(i, 16);
      aad.writeUInt8(i === chunks - 1 ? 1 : 0, 20);
      const cipher = createCipheriv("aes-256-gcm", Buffer.from(raw), iv);
      cipher.setAAD(Buffer.concat([aad, contextBytes]));
      const body = Buffer.concat([
        cipher.update(plain.slice(i * chunkSize, (i + 1) * chunkSize)),
        cipher.final(),
      ]);
      expected.push(body, cipher.getAuthTag());
    }

    const actual = await encryptBytes(key, plain, { chunkSize, prefix, context });
    expect(Array.from(actual)).toEqual(Array.from(Buffer.concat(expected)));
  }

  it("is NBE1, a chunk size, a prefix, then AES-256-GCM chunks (rebuilt here with Node's crypto)", async () => {
    await expectSpecFormat(undefined);
  });

  it("appends the UTF-8 of the context to every chunk's AAD (rebuilt here with Node's crypto)", async () => {
    await expectSpecFormat(syncPathContext("/NoteBerg/notebooks/nb1/notes/Grüße.json"));
  });

  it("adds 16 bytes of header and 16 bytes of tag per chunk", async () => {
    const key = await keyFrom();
    expect((await encryptBytes(key, bytesOf(0))).length).toBe(16 + 16);
    expect((await encryptBytes(key, bytesOf(100), { chunkSize: 100 })).length).toBe(16 + 100 + 16);
    expect((await encryptBytes(key, bytesOf(101), { chunkSize: 100 })).length).toBe(16 + 101 + 32);
  });
});

describe("encrypting and decrypting", () => {
  const SIZES = [0, 1, 15, 16, 99, 100, 101, 199, 200, 201, 1000];

  it.each(SIZES)("returns %i bytes unchanged", async (n) => {
    const key = await keyFrom();
    const plain = bytesOf(n);
    const sealed = await encryptBytes(key, plain, { chunkSize: 100 });
    expect(Array.from(await decryptBytes(key, sealed))).toEqual(Array.from(plain));
  });

  it("makes different output every time, and none of it is readable", async () => {
    const key = await keyFrom();
    const plain = text('{"title":"Secret diary","strokes":[1,2,3]}');
    const a = await encryptBytes(key, plain);
    const b = await encryptBytes(key, plain);
    expect(Array.from(a)).not.toEqual(Array.from(b));
    expect(new TextDecoder("latin1").decode(a)).not.toContain("Secret diary");
  });

  it("handles a Blob the same way, in several chunks", async () => {
    const key = await keyFrom();
    const plain = bytesOf(5000);
    const sealed = await encryptBlob(key, new Blob([plain]), { chunkSize: 1024 });
    expect(sealed).toBeInstanceOf(Blob);
    expect(sealed.size).toBe(16 + 5000 + 5 * 16);
    const back = await decryptBlob(key, sealed);
    expect(Array.from(new Uint8Array(await back.arrayBuffer()))).toEqual(Array.from(plain));
  });
});

describe("what it refuses", () => {
  async function sealed(chunkSize = 100, n = 350) {
    const key = await keyFrom();
    return { key, plain: bytesOf(n), data: await encryptBytes(key, bytesOf(n), { chunkSize }) };
  }
  const CHUNK = 100 + 16;

  it("a wrong key", async () => {
    const { data } = await sealed();
    await expectCryptoError(
      decryptBytes(await keyFrom("another passphrase"), data),
      "decrypt_failed",
    );
  });

  it("a changed byte anywhere: header, first chunk, middle, last tag", async () => {
    const { key, data } = await sealed();
    for (const at of [5, 9, 16 + 3, 16 + CHUNK + 40, data.length - 1]) {
      const copy = data.slice();
      copy[at] ^= 1;
      await expectCryptoError(decryptBytes(key, copy));
    }
  });

  it("a file cut after a whole chunk (an attacker dropping the end)", async () => {
    const { key, data } = await sealed();
    await expectCryptoError(decryptBytes(key, data.slice(0, 16 + CHUNK * 2)), "decrypt_failed");
  });

  it("a file cut in the middle of a chunk", async () => {
    const { key, data } = await sealed();
    await expectCryptoError(decryptBytes(key, data.slice(0, data.length - 7)));
  });

  it("a chunk added, repeated or moved", async () => {
    const { key, data } = await sealed();
    const first = data.slice(16, 16 + CHUNK);
    const second = data.slice(16 + CHUNK, 16 + CHUNK * 2);
    const join = (...parts) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    const header = data.slice(0, 16);
    const rest = data.slice(16 + CHUNK * 2);
    await expectCryptoError(decryptBytes(key, join(data, first)));
    await expectCryptoError(decryptBytes(key, join(header, first, first, rest)));
    await expectCryptoError(decryptBytes(key, join(header, second, first, rest)));
  });

  it("something that was never encrypted, and says so", async () => {
    const key = await keyFrom();
    await expectCryptoError(
      decryptBytes(key, text('{"id":"n1","title":"plain note"}')),
      "not_encrypted",
    );
    await expectCryptoError(decryptBytes(key, bytesOf(0)), "not_encrypted");
  });

  it("a Blob that was changed", async () => {
    const key = await keyFrom();
    const data = new Uint8Array(
      await (await encryptBlob(key, new Blob([bytesOf(3000)]), { chunkSize: 1024 })).arrayBuffer(),
    );
    data[40] ^= 1;
    await expectCryptoError(decryptBlob(key, new Blob([data])), "decrypt_failed");
  });
});

describe("the context (where the data belongs)", () => {
  it("decrypts only under the context it was encrypted with", async () => {
    const key = await keyFrom();
    const a = syncPathContext("/NoteBerg/notebooks/nb1/notes/a.json");
    const b = syncPathContext("/NoteBerg/notebooks/nb1/notes/b.json");
    const sealed = await encryptBytes(key, text("note a"), { context: a });
    expect(new TextDecoder().decode(await decryptBytes(key, sealed, { context: a }))).toBe(
      "note a",
    );
    await expectCryptoError(decryptBytes(key, sealed, { context: b }), "decrypt_failed");
    await expectCryptoError(decryptBytes(key, sealed), "decrypt_failed");
  });

  it("does not let data without a context decrypt under one", async () => {
    const key = await keyFrom();
    const sealed = await encryptBytes(key, text("local"));
    await expectCryptoError(
      decryptBytes(key, sealed, { context: syncPathContext("/NoteBerg/x.json") }),
      "decrypt_failed",
    );
  });

  it("works the same for Blobs", async () => {
    const key = await keyFrom();
    const context = syncPathContext("/NoteBerg/notebooks/nb1/notes/n1_media/f.png");
    const sealed = await encryptBlob(key, new Blob([bytesOf(3000)]), { chunkSize: 1024, context });
    const back = await decryptBlob(key, sealed, { context });
    expect(back.size).toBe(3000);
    await expectCryptoError(
      decryptBlob(key, sealed, { context: syncPathContext("/NoteBerg/other.png") }),
      "decrypt_failed",
    );
  });

  it("is the same path however a provider or the engine spelled it", () => {
    const canonical = syncPathContext("/NoteBerg/notebooks/nb1/notes/n1.json");
    expect(syncPathContext("/noteberg/Notebooks/NB1/notes/N1.JSON")).toBe(canonical);
    expect(syncPathContext("NoteBerg/notebooks/nb1/notes/n1.json")).toBe(canonical);
    expect(syncPathContext("/NoteBerg//notebooks/nb1/notes/n1.json/")).toBe(canonical);
    // "é" composed and decomposed
    expect(syncPathContext("/NoteBerg/caf\u00e9.json")).toBe(
      syncPathContext("/NoteBerg/cafe\u0301.json"),
    );
    expect(syncPathContext("/NoteBerg/notebooks/nb1/notes/n2.json")).not.toBe(canonical);
  });
});

describe("the key check (is this the right passphrase?)", () => {
  it("lets the right passphrase through and gives its key", async () => {
    const { keycheck, key } = await createKeyCheck("my passphrase", { iterations: ITER });
    const again = await verifyPassphrase("my passphrase", keycheck);
    expect(await exportKey(again)).toBe(await exportKey(key));
  });

  it("refuses a wrong passphrase", async () => {
    const { keycheck } = await createKeyCheck("my passphrase", { iterations: ITER });
    await expectCryptoError(verifyPassphrase("my passphrasf", keycheck), "wrong_passphrase");
  });

  it("holds no passphrase and no key, only what is needed to check one", async () => {
    const { keycheck, key } = await createKeyCheck("my passphrase", { iterations: ITER });
    const json = JSON.stringify(keycheck);
    expect(json).not.toContain("my passphrase");
    expect(json).not.toContain(await exportKey(key));
    expect(Object.keys(keycheck).sort()).toEqual(["check", "iterations", "kdf", "salt", "v"]);
    expect(keycheck.iterations).toBe(ITER);
  });

  it("uses a new salt for every set-up", async () => {
    const a = await createKeyCheck("same", { iterations: ITER });
    const b = await createKeyCheck("same", { iterations: ITER });
    expect(a.keycheck.salt).not.toBe(b.keycheck.salt);
  });

  it("refuses a key check that was changed", async () => {
    const { keycheck } = await createKeyCheck("p", { iterations: ITER });
    const broken = { ...keycheck, check: b64(bytesOf(40)) };
    await expectCryptoError(verifyPassphrase("p", broken), "wrong_passphrase");
    await expectCryptoError(verifyPassphrase("p", { v: 2 }), "unsupported");
  });

  it("refuses a key check with invalid iterations or salt", async () => {
    const { keycheck } = await createKeyCheck("p", { iterations: ITER });
    for (const bad of [
      { ...keycheck, iterations: 0 },
      { ...keycheck, iterations: -10 },
      { ...keycheck, iterations: 1.5 },
      { ...keycheck, iterations: 10_000_000 },
      { ...keycheck, iterations: "1000" },
      { ...keycheck, salt: 123 },
      { ...keycheck, salt: "not-valid-base64!!!" },
      { ...keycheck, salt: b64(bytesOf(8)) },
    ]) {
      await expectCryptoError(verifyPassphrase("p", bad), "unsupported");
    }
  });
});

describe("checking a key against a key check", () => {
  it("is true for the key the key check was made with, false for any other", async () => {
    const { keycheck, key } = await createKeyCheck("p", { iterations: ITER });
    expect(await keyMatchesKeyCheck(key, keycheck)).toBe(true);
    const other = await keyFrom("another");
    expect(await keyMatchesKeyCheck(other, keycheck)).toBe(false);
  });

  it("is false for a key check that was changed or is not one", async () => {
    const { keycheck, key } = await createKeyCheck("p", { iterations: ITER });
    expect(await keyMatchesKeyCheck(key, { ...keycheck, check: b64(bytesOf(40)) })).toBe(false);
    expect(await keyMatchesKeyCheck(key, { v: 2 })).toBe(false);
    expect(await keyMatchesKeyCheck(key, null)).toBe(false);
  });
});
