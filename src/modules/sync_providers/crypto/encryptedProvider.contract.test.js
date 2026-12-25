/**
 * The encryption wrapper is itself a SyncProvider, so it must pass the same
 * contract as the providers it wraps: encryption may not change what the engine
 * can rely on. It runs over the in-memory reference and over OneDrive (Graph
 * mock). The harness shows the contract what is on the "server" in the clear, by
 * decrypting it, and seeds the "server" with encrypted files.
 */
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { createMemoryBackend } from "../__contract__/memoryBackend.js";
import { describeProviderContract } from "../__contract__/providerContract.js";
import { createGraphHarness } from "../onedrive/graphTestHarness.js";
import { withEncryption } from "./encryptedProvider.js";
import { decryptBytes, deriveKey, encryptBytes, syncPathContext } from "./syncCrypto.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const bytesOf = (content) =>
  typeof content === "string" ? new TextEncoder().encode(content) : content;

/** @param raw  { provider, makeProvider, seedFolder, seedBytes, rawBytes, has, ...faults } */
async function encryptedHarness(raw) {
  const key = await deriveKey("test passphrase", new Uint8Array(16), 1000);
  const wrap = (inner, options = {}) =>
    withEncryption(inner, { getKey: async () => key, chunkSize: options.chunkSize });
  const plain = async (path) => {
    const stored = raw.rawBytes(path);
    return stored ? decryptBytes(key, stored, { context: syncPathContext(path) }) : null;
  };
  return {
    provider: wrap(raw.provider),
    makeProvider: (options = {}) => wrap(raw.makeProvider(options), options),
    seed: async (path, content) =>
      raw.seedBytes(
        path,
        await encryptBytes(key, bytesOf(content), { context: syncPathContext(path) }),
      ),
    seedFolder: raw.seedFolder,
    stored: async (path) => {
      const bytes = await plain(path);
      return bytes ? new TextDecoder().decode(bytes) : null;
    },
    storedBytes: plain,
    has: raw.has,
    failNextWrite: raw.failNextWrite,
    failEveryWrite: raw.failEveryWrite,
    clearFaults: raw.clearFaults,
    setPageSize: raw.setPageSize,
    requestCount: raw.requestCount,
    signOut: raw.signOut,
  };
}

async function overMemory() {
  const backend = createMemoryBackend({ retries: true, mtimeControl: true });
  return encryptedHarness({
    provider: backend.provider,
    makeProvider: backend.makeProvider,
    seedFolder: (p) => backend.seedFolder(p),
    seedBytes: (p, bytes) => backend.seed(p, bytes),
    rawBytes: (p) => backend.storedBytes(p),
    has: (p) => backend.has(p),
    failNextWrite: backend.failNextWrite,
    failEveryWrite: backend.failEveryWrite,
    clearFaults: backend.clearFaults,
    setPageSize: backend.setPageSize,
    requestCount: backend.requestCount,
    signOut: backend.signOut,
  });
}

async function overOneDrive() {
  const graph = await createGraphHarness();
  return encryptedHarness({
    provider: graph.provider,
    makeProvider: graph.makeProvider,
    seedFolder: graph.seedFolder,
    seedBytes: (p, bytes) => graph.seed(p, bytes),
    rawBytes: (p) => graph.storedBytes(p),
    has: graph.has,
    failNextWrite: graph.failNextWrite,
    failEveryWrite: graph.failEveryWrite,
    clearFaults: graph.clearFaults,
    setPageSize: graph.setPageSize,
    requestCount: graph.requestCount,
    signOut: graph.signOut,
  });
}

const t = { describe, it, beforeEach, afterEach };
describeProviderContract("encryption over the in-memory reference", overMemory, t);
describeProviderContract("encryption over OneDrive", overOneDrive, t);
