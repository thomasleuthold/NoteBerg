/**
 * What the encryption wrapper adds to a provider: the server sees nothing but
 * ciphertext, nothing is sent without a key, and what cannot be decrypted is
 * reported, never passed on as if it were content.
 */
import { describe, expect, it, vi } from "vitest";
import { createMemoryBackend } from "../__contract__/memoryBackend.js";
import { withEncryption } from "./encryptedProvider.js";
import { KEYCHECK_PATH } from "./keyManager.js";
import { withPlainFolder } from "./plainProvider.js";
import { CryptoError, deriveKey } from "./syncCrypto.js";

const NB = "/NoteBerg/notebooks/nb1";

async function setup({ key: keyOption } = {}) {
  const backend = createMemoryBackend();
  const key = keyOption === undefined ? await deriveKey("pw", new Uint8Array(16), 1000) : keyOption;
  const holder = { key };
  const provider = withEncryption(backend.provider, {
    getKey: async () => holder.key,
    chunkSize: 1024,
  });
  await backend.seedFolder(`${NB}/notes`);
  return { backend, provider, holder, key };
}

async function expectCode(promise, code) {
  let error = null;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(CryptoError);
  expect(error.code).toBe(code);
}

describe("what the server sees", () => {
  it("holds ciphertext only, under the names the engine chose", async () => {
    const { backend, provider } = await setup();
    await provider.write(`${NB}/notes/n1.json`, '{"title":"My secret diary"}');
    const onServer = new TextDecoder("latin1").decode(backend.storedBytes(`${NB}/notes/n1.json`));
    expect(onServer).not.toContain("secret diary");
    expect(onServer.startsWith("NBE1")).toBe(true);
    expect((await provider.list(`${NB}/notes`)).map((i) => i.name)).toEqual(["n1.json"]);
  });

  it("encrypts a large file in several chunks and gives it back whole", async () => {
    const { backend, provider } = await setup();
    await backend.seedFolder(`${NB}/notes/n1_media`);
    const bytes = Uint8Array.from({ length: 5000 }, (_, i) => (i * 17) % 256);
    await provider.write(`${NB}/notes/n1_media/f.bin`, new Blob([bytes]));
    expect(backend.storedBytes(`${NB}/notes/n1_media/f.bin`).length).toBe(16 + 5000 + 5 * 16);
    const read = await provider.read(`${NB}/notes/n1_media/f.bin`, { binary: true });
    expect(Array.from(new Uint8Array(await read.content.arrayBuffer()))).toEqual(Array.from(bytes));
  });

  it("passes the etag of the stored file through unchanged", async () => {
    const { backend, provider } = await setup();
    const etag = await provider.write(`${NB}/notes/n1.json`, "x");
    expect(etag).toBe(await backend.provider.etagOf(`${NB}/notes/n1.json`));
  });

  it("is declared as encrypted, with the capabilities of what it wraps", async () => {
    const { backend, provider } = await setup();
    expect(provider.encrypted).toBe(true);
    expect(provider.id).toBe(backend.provider.id);
    expect(provider.capabilities).toEqual(backend.provider.capabilities);
  });

  it("keeps the key check file out of the engine's sight", async () => {
    const { backend, provider } = await setup();
    await backend.provider.write(KEYCHECK_PATH, "{}");
    await provider.write(`${NB}/notes/n1.json`, "x");
    expect((await provider.listTree("/NoteBerg")).map((i) => i.path)).toEqual([
      `${NB}/notes/n1.json`,
    ]);
    expect(await provider.list("/NoteBerg")).toEqual([]);
  });

  it("hides keycheck and plain markers case-insensitively on both encrypted and plain wrappers", async () => {
    const { backend, provider } = await setup();
    const inner = {
      ...backend.provider,
      list: async () => [
        { name: "_KEYCHECK.JSON", path: "/NoteBerg/_KEYCHECK.JSON", isCollection: false },
        { name: "_Plain.json", path: "/noteberg/_Plain.json", isCollection: false },
        { name: "note.json", path: `${NB}/notes/note.json`, isCollection: false },
      ],
      listTree: async () => [
        { name: "_KEYCHECK.JSON", path: "/NoteBerg/_KEYCHECK.JSON", isCollection: false },
        { name: "_Plain.json", path: "/noteberg/_Plain.json", isCollection: false },
        { name: "note.json", path: `${NB}/notes/note.json`, isCollection: false },
      ],
    };
    const key = await deriveKey("pw", new Uint8Array(16), 1000);
    const enc = withEncryption(inner, { getKey: async () => key });
    const plain = withPlainFolder(inner);
    for (const wrapped of [enc, plain]) {
      expect((await wrapped.list("/NoteBerg")).map((i) => i.name)).toEqual(["note.json"]);
      expect((await wrapped.listTree("/NoteBerg")).map((i) => i.name)).toEqual(["note.json"]);
    }
    expect(provider.encrypted).toBe(true);
  });

  it("reserves 2x ciphertext bytes for binary reads to account for plaintext assembly", async () => {
    const { backend, provider } = await setup();
    await backend.seedFolder(`${NB}/notes/n1_media`);
    const plainBytes = Uint8Array.from({ length: 100 }, (_, i) => i % 256);
    await provider.write(`${NB}/notes/n1_media/f.bin`, new Blob([plainBytes]));
    const cipherSize = backend.storedBytes(`${NB}/notes/n1_media/f.bin`).length;
    const release = vi.fn();
    const reserve = vi.fn(async () => release);
    const res = await provider.read(`${NB}/notes/n1_media/f.bin`, { binary: true, reserve });
    expect(reserve).toHaveBeenCalledWith(cipherSize * 2);
    expect(res.releaseBudget).toBe(release);
  });
});

describe("without the key", () => {
  it("sends nothing and reads nothing, and says a key is missing", async () => {
    const { backend, provider } = await setup({ key: null });
    await expectCode(provider.write(`${NB}/notes/n1.json`, "x"), "key_missing");
    await expectCode(provider.read(`${NB}/notes/n1.json`), "key_missing");
    expect(backend.has(`${NB}/notes/n1.json`)).toBe(false);
  });

  it("refuses remove, mkdir, etagOf and listings without calling the backend", async () => {
    const { backend, provider } = await setup({ key: null });
    backend.seed(`${NB}/notes/n1.json`, "seeded");
    const spies = ["remove", "mkdir", "etagOf", "list", "listFolders", "listTree"].map((m) =>
      vi.spyOn(backend.provider, m),
    );
    await expectCode(provider.remove(`${NB}/notes/n1.json`), "key_missing");
    await expectCode(provider.mkdir(`${NB}/notes/sub`), "key_missing");
    await expectCode(provider.etagOf(`${NB}/notes/n1.json`), "key_missing");
    await expectCode(provider.list(`${NB}/notes`), "key_missing");
    await expectCode(provider.listFolders(NB), "key_missing");
    await expectCode(provider.listTree("/NoteBerg"), "key_missing");
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(backend.has(`${NB}/notes/n1.json`)).toBe(true);
    expect(backend.has(`${NB}/notes/sub`)).toBe(false);
  });

  it("is not signed in, even though the provider is, so sync waits for the passphrase", async () => {
    const { provider, holder } = await setup({ key: null });
    expect(await provider.isAuthenticated()).toBe(false);
    holder.key = await deriveKey("pw", new Uint8Array(16), 1000);
    expect(await provider.isAuthenticated()).toBe(true);
  });

  it("is not signed in when the provider is not, key or no key", async () => {
    const { backend, provider } = await setup();
    await backend.signOut();
    expect(await provider.isAuthenticated()).toBe(false);
  });
});

describe("what cannot be decrypted", () => {
  it("is reported as a wrong key when the key is not the one that encrypted it", async () => {
    const { provider, holder } = await setup();
    await provider.write(`${NB}/notes/n1.json`, "x");
    holder.key = await deriveKey("another passphrase", new Uint8Array(16), 1000);
    await expectCode(provider.read(`${NB}/notes/n1.json`), "decrypt_failed");
  });

  it("is reported as changed when the server moved another file's content to this path", async () => {
    const { backend, provider } = await setup();
    await provider.write(`${NB}/notes/a.json`, '{"id":"a"}');
    await provider.write(`${NB}/notes/b.json`, '{"id":"b"}');
    backend.seed(`${NB}/notes/a.json`, backend.storedBytes(`${NB}/notes/b.json`));
    await expectCode(provider.read(`${NB}/notes/a.json`), "decrypt_failed");
    expect((await provider.read(`${NB}/notes/b.json`)).content).toBe('{"id":"b"}');
  });

  it("is reported as changed when a media file is swapped for one of another note", async () => {
    const { backend, provider } = await setup();
    await backend.seedFolder(`${NB}/notes/n1_media`);
    await backend.seedFolder(`${NB}/notes/n2_media`);
    await provider.write(`${NB}/notes/n2_media/f.png`, new Blob([Uint8Array.of(1, 2, 3)]));
    backend.seed(`${NB}/notes/n1_media/f.png`, backend.storedBytes(`${NB}/notes/n2_media/f.png`));
    await expectCode(
      provider.read(`${NB}/notes/n1_media/f.png`, { binary: true }),
      "decrypt_failed",
    );
  });

  it("is reported as not encrypted when the file was never encrypted", async () => {
    const { backend, provider } = await setup();
    backend.seed(`${NB}/notes/plain.json`, '{"title":"written without encryption"}');
    await expectCode(provider.read(`${NB}/notes/plain.json`), "not_encrypted");
  });

  it("hands back the media budget when a download cannot be decrypted", async () => {
    const { backend, provider } = await setup();
    await backend.seedFolder(`${NB}/notes/n1_media`);
    backend.seed(`${NB}/notes/n1_media/f.bin`, "not encrypted at all, just bytes");
    const release = vi.fn();
    const reserve = vi.fn(async () => release);
    await expectCode(
      provider.read(`${NB}/notes/n1_media/f.bin`, { binary: true, reserve }),
      "not_encrypted",
    );
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("still reports a missing file as missing, not as an error", async () => {
    const { provider } = await setup();
    expect(await provider.read(`${NB}/notes/none.json`)).toMatchObject({
      content: null,
      etag: null,
    });
  });
});
