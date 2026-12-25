/**
 * Setting up and joining the encryption of a provider's folder: the first device
 * chooses a passphrase and leaves a key check next to the data; every other
 * device proves it knows the passphrase against that check. The passphrase is
 * never stored; the derived key is kept in the keystore.
 */
import { describe, expect, it } from "vitest";
import { createMemoryBackend } from "../__contract__/memoryBackend.js";
import { createMemoryKeystore } from "../__contract__/memoryKeystore.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createKeyManager, KEYCHECK_PATH, PLAIN_MARKER_PATH } from "./keyManager.js";
import { CryptoError, decryptBytes, encryptBytes, exportKey } from "./syncCrypto.js";

const ITER = 1000;

function device(backend, keystore = createMemoryKeystore()) {
  return {
    keystore,
    manager: createKeyManager({
      providerId: "onedrive",
      rawProvider: backend.provider,
      secrets: createChunkedSecrets(keystore),
      iterations: ITER,
    }),
  };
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

describe("the first device", () => {
  it("finds an empty folder and no key", async () => {
    const { manager } = device(createMemoryBackend());
    expect(await manager.inspect()).toEqual({
      local: false,
      remote: "absent",
      remoteHasData: false,
    });
    expect(await manager.getKey()).toBeNull();
    expect(await manager.hasKey()).toBe(false);
  });

  it("sets up: leaves a key check in the folder, keeps the key, never the passphrase", async () => {
    const backend = createMemoryBackend();
    const { manager, keystore } = device(backend);
    await manager.setUp("my passphrase");

    const onServer = backend.stored(KEYCHECK_PATH);
    expect(JSON.parse(onServer).kdf).toBe("PBKDF2-SHA256");
    expect(onServer).not.toContain("my passphrase");
    expect(await manager.hasKey()).toBe(true);
    expect([...keystore.map.values()].join("")).not.toContain("my passphrase");
    expect(await manager.inspect()).toMatchObject({ local: true, remote: "present" });
  });

  it("keeps the key across a restart (a new manager on the same keystore)", async () => {
    const backend = createMemoryBackend();
    const first = device(backend);
    await first.manager.setUp("pw");
    const second = device(backend, first.keystore);
    expect(await second.manager.hasKey()).toBe(true);
    expect(await exportKey(await second.manager.getKey())).toBe(
      await exportKey(await first.manager.getKey()),
    );
  });

  it("does not set up in a folder that already holds data written without a key check", async () => {
    const backend = createMemoryBackend();
    backend.seedNotebook("nb1", { title: "old" });
    const { manager } = device(backend);
    expect((await manager.inspect()).remoteHasData).toBe(true);
    await expectCode(manager.setUp("pw"), "folder_not_empty");
    expect(backend.stored(KEYCHECK_PATH)).toBeNull();
  });
});

describe("another device", () => {
  async function firstDeviceWithData() {
    const backend = createMemoryBackend();
    const first = device(backend);
    await first.manager.setUp("shared passphrase");
    const sealed = await encryptBytes(
      await first.manager.getKey(),
      new TextEncoder().encode("note"),
    );
    return { backend, first, sealed };
  }

  it("joins with the right passphrase and can read what the first device wrote", async () => {
    const { backend, sealed } = await firstDeviceWithData();
    const second = device(backend);
    expect((await second.manager.inspect()).remote).toBe("present");
    await second.manager.join("shared passphrase");
    const plain = await decryptBytes(await second.manager.getKey(), sealed);
    expect(new TextDecoder().decode(plain)).toBe("note");
  });

  it("is turned away with a wrong passphrase, and keeps no key", async () => {
    const { backend } = await firstDeviceWithData();
    const second = device(backend);
    await expectCode(second.manager.join("not the passphrase"), "wrong_passphrase");
    expect(await second.manager.hasKey()).toBe(false);
    expect(second.keystore.map.size).toBe(0);
  });

  it("cannot join a folder that has no key check", async () => {
    const { manager } = device(createMemoryBackend());
    await expectCode(manager.join("pw"), "no_keycheck");
  });

  it("cannot set up a second time, and the first key check stays", async () => {
    const { backend } = await firstDeviceWithData();
    const before = backend.stored(KEYCHECK_PATH);
    const second = device(backend);
    await expectCode(second.manager.setUp("another one"), "already_set_up");
    expect(backend.stored(KEYCHECK_PATH)).toBe(before);
    expect(await second.manager.hasKey()).toBe(false);
  });

  it("loses a race to set up at the same moment: one wins, the other is told", async () => {
    const backend = createMemoryBackend();
    const a = device(backend);
    const b = device(backend);
    const results = await Promise.allSettled([a.manager.setUp("a"), b.manager.setUp("b")]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    const lost = results.find((r) => r.status === "rejected");
    expect(lost.reason.code).toBe("already_set_up");
  });
});

describe("forgetting", () => {
  it("removes the key from this device and leaves the folder alone", async () => {
    const backend = createMemoryBackend();
    const { manager, keystore } = device(backend);
    await manager.setUp("pw");
    await manager.forget();
    expect(await manager.hasKey()).toBe(false);
    expect(keystore.map.size).toBe(0);
    expect(backend.stored(KEYCHECK_PATH)).not.toBeNull();
  });
});

describe("checking the key of this device against the folder", () => {
  it("is ok when it is the folder's key", async () => {
    const backend = createMemoryBackend();
    const { manager } = device(backend);
    await manager.setUp("pw");
    expect(await manager.verifyLocalKey()).toBe("ok");
  });

  it("says there is no key on this device", async () => {
    const backend = createMemoryBackend();
    await device(backend).manager.setUp("pw");
    expect(await device(backend).manager.verifyLocalKey()).toBe("no_key");
  });

  it("says the folder has no key check (it was reset)", async () => {
    const backend = createMemoryBackend();
    const { manager } = device(backend);
    await manager.setUp("pw");
    await backend.provider.remove(KEYCHECK_PATH);
    expect(await manager.verifyLocalKey()).toBe("no_keycheck");
  });

  it("says mismatch when the folder's key check belongs to another key", async () => {
    const backend = createMemoryBackend();
    const { manager } = device(backend);
    await manager.setUp("pw");
    const other = createMemoryBackend();
    await device(other).manager.setUp("different");
    await backend.provider.write(KEYCHECK_PATH, other.stored(KEYCHECK_PATH));
    expect(await manager.verifyLocalKey()).toBe("mismatch");
  });
});

describe("a folder that is not encrypted", () => {
  it("is set up by the first device, which leaves a marker and no key", async () => {
    const backend = createMemoryBackend();
    const { manager, keystore } = device(backend);
    await manager.setUpPlain();
    expect(JSON.parse(backend.stored(PLAIN_MARKER_PATH))).toMatchObject({ format: "plain" });
    expect(backend.stored(KEYCHECK_PATH)).toBeNull();
    expect(await manager.hasKey()).toBe(false);
    expect(keystore.map.size).toBe(0);
  });

  it("shows other devices that it is unencrypted, and they follow it without a passphrase", async () => {
    const backend = createMemoryBackend();
    await device(backend).manager.setUpPlain();
    const second = device(backend);
    expect(await second.manager.inspect()).toMatchObject({ remote: "plain", remoteHasData: true });
    await second.manager.joinPlain();
    expect(await second.manager.verifyPlain()).toBe("ok");
  });

  it("is not set up in a folder that already holds data from before a choice", async () => {
    const backend = createMemoryBackend();
    backend.seedNotebook("nb1", { title: "old" });
    await expectCode(device(backend).manager.setUpPlain(), "folder_not_empty");
    expect(backend.stored(PLAIN_MARKER_PATH)).toBeNull();
  });

  it("cannot be chosen once the folder is encrypted, and a passphrase cannot be set on a plain one", async () => {
    const encrypted = createMemoryBackend();
    await device(encrypted).manager.setUp("pw");
    await expectCode(device(encrypted).manager.setUpPlain(), "already_set_up");
    await expectCode(device(encrypted).manager.joinPlain(), "not_plain");

    const plain = createMemoryBackend();
    await device(plain).manager.setUpPlain();
    await expectCode(device(plain).manager.setUp("pw"), "already_set_up");
    expect(plain.stored(KEYCHECK_PATH)).toBeNull();
  });

  it("cannot be joined before anyone chose it", async () => {
    await expectCode(device(createMemoryBackend()).manager.joinPlain(), "not_plain");
  });

  it("tells a device that follows it when the folder changed", async () => {
    const backend = createMemoryBackend();
    const { manager } = device(backend);
    await manager.setUpPlain();
    await backend.provider.remove(PLAIN_MARKER_PATH);
    expect(await manager.verifyPlain()).toBe("no_marker");
    await device(backend).manager.setUp("pw");
    expect(await manager.verifyPlain()).toBe("encrypted");
  });

  it("never leaves both modes in the folder when two devices choose at the same moment", async () => {
    const backend = createMemoryBackend();
    await Promise.allSettled([
      device(backend).manager.setUpPlain(),
      device(backend).manager.setUp("pw"),
    ]);
    const hasKeycheck = backend.stored(KEYCHECK_PATH) !== null;
    const hasMarker = backend.stored(PLAIN_MARKER_PATH) !== null;
    expect(hasKeycheck && hasMarker).toBe(false);
  });
});
