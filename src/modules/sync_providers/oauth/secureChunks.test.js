/**
 * Windows Credential Manager refuses secrets above about 1,280 characters, and a
 * Microsoft refresh token can be longer: a secret is split across several entries.
 */
import { describe, expect, it } from "vitest";
import { createMemoryKeystore } from "../__contract__/memoryKeystore.js";
import { createChunkedSecrets } from "./secureChunks.js";

describe("chunked secrets", () => {
  it("stores a value longer than the keystore's limit and reads it back", async () => {
    const keystore = createMemoryKeystore({ maxChars: 1000 });
    const secrets = createChunkedSecrets(keystore);
    const value = "x".repeat(5000) + JSON.stringify({ unicode: "äöü 笔记" });
    await secrets.save("k", value);
    expect(await secrets.get("k")).toBe(value);
    // Every entry the keystore holds is within its limit (the fake throws otherwise)
    expect(keystore.map.size).toBeGreaterThan(1);
  });

  it("keeps a short value in one entry", async () => {
    const keystore = createMemoryKeystore();
    const secrets = createChunkedSecrets(keystore);
    await secrets.save("k", "short");
    expect(await secrets.get("k")).toBe("short");
    expect(keystore.map.size).toBe(1);
  });

  it("returns null for something that was never stored", async () => {
    expect(await createChunkedSecrets(createMemoryKeystore()).get("nothing")).toBeNull();
  });

  it("removes the old chunks when a shorter value replaces a longer one", async () => {
    const keystore = createMemoryKeystore();
    const secrets = createChunkedSecrets(keystore);
    await secrets.save("k", "y".repeat(4000));
    await secrets.save("k", "tiny");
    expect(await secrets.get("k")).toBe("tiny");
    expect(keystore.map.size).toBe(1);
  });

  it("removes every entry of a value", async () => {
    const keystore = createMemoryKeystore();
    const secrets = createChunkedSecrets(keystore);
    await secrets.save("k", "z".repeat(4000));
    await secrets.remove("k");
    expect(keystore.map.size).toBe(0);
    expect(await secrets.get("k")).toBeNull();
  });

  it("reads nothing rather than a part when an entry has gone missing", async () => {
    const keystore = createMemoryKeystore();
    const secrets = createChunkedSecrets(keystore);
    await secrets.save("k", "w".repeat(4000));
    const chunkKey = [...keystore.map.keys()].find((key) => key !== "k");
    keystore.map.delete(chunkKey);
    expect(await secrets.get("k")).toBeNull();
  });

  it("keeps two values apart", async () => {
    const secrets = createChunkedSecrets(createMemoryKeystore());
    await secrets.save("a", "A".repeat(3000));
    await secrets.save("b", "B".repeat(3000));
    expect(await secrets.get("a")).toBe("A".repeat(3000));
    expect(await secrets.get("b")).toBe("B".repeat(3000));
  });

  it("keeps the previous chunked secret intact if overwriting fails on a later chunk", async () => {
    const keystore = createMemoryKeystore();
    const secrets = createChunkedSecrets(keystore);
    const first = "A".repeat(3000);
    await secrets.save("k", first);

    const realSave = keystore.save;
    let saves = 0;
    keystore.save = async (key, value) => {
      saves++;
      if (saves === 2) throw new Error("disk full on chunk 2");
      return realSave(key, value);
    };

    await expect(secrets.save("k", "B".repeat(3000))).rejects.toThrow(/disk full/);
    keystore.save = realSave;
    expect(await secrets.get("k")).toBe(first);
  });

  it("leaves no orphaned parts behind when a first-time chunked save fails midway", async () => {
    const keystore = createMemoryKeystore();
    const secrets = createChunkedSecrets(keystore);
    const realSave = keystore.save;
    let saves = 0;
    keystore.save = async (key, value) => {
      saves++;
      if (saves === 3) throw new Error("disk full on chunk 3");
      return realSave(key, value);
    };
    await expect(secrets.save("k", "C".repeat(3000))).rejects.toThrow(/disk full/);
    keystore.save = realSave;
    expect(keystore.map.size).toBe(0);
    expect(await secrets.get("k")).toBeNull();
  });

  it("reads legacy chunked headers and cleans up legacy parts on overwrite", async () => {
    const keystore = createMemoryKeystore();
    keystore.map.set("k", "chunked:2");
    keystore.map.set("k.1", "hello-");
    keystore.map.set("k.2", "world");
    const secrets = createChunkedSecrets(keystore);
    expect(await secrets.get("k")).toBe("hello-world");

    await secrets.save("k", "B".repeat(2500));
    expect(await secrets.get("k")).toBe("B".repeat(2500));
    expect(keystore.map.has("k.1")).toBe(false);
    expect(keystore.map.has("k.2")).toBe(false);
  });

  it("returns null for malformed chunked headers", async () => {
    const keystore = createMemoryKeystore();
    const secrets = createChunkedSecrets(keystore);
    for (const bad of ["chunked:", "chunked:0", "chunked:abc", "chunked:g1:0", "chunked:g1:bad"]) {
      keystore.map.set("k", bad);
      expect(await secrets.get("k")).toBeNull();
    }
  });
});
