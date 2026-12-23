/**
 * The Nextcloud SyncProvider against the shared contract, with the stateful
 * WebDAV mock (__fixtures__/mockWebDAVServer.js) standing in for the server.
 */
import { fetch } from "@tauri-apps/plugin-http";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { MockWebDAVServer, wireMockServer } from "../../__fixtures__/mockWebDAVServer.js";
import { describeProviderContract } from "../__contract__/providerContract.js";
import { dropCredentialsCache } from "./nextcloudAuth.js";
import { createNextcloudProvider } from "./nextcloudProvider.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const secrets = new Map();
vi.mock("../../secureStorage.js", () => ({
  saveSecureCredential: vi.fn(async (key, value) => void secrets.set(key, value)),
  getSecureCredential: vi.fn(async (key) => secrets.get(key) ?? null),
  deleteSecureCredential: vi.fn(async (key) => void secrets.delete(key)),
}));

function folderEntry() {
  return { isCollection: true, mtime: new Date() };
}

function createHarness() {
  vi.clearAllMocks();
  secrets.clear();
  dropCredentialsCache();
  const server = new MockWebDAVServer();
  wireMockServer(fetch, server);
  secrets.set(
    "nextcloud_credentials",
    JSON.stringify({
      serverUrl: server.baseUrl,
      loginName: server.loginName,
      appPassword: "app-password-123",
    }),
  );

  const ensureFolders = (path) => {
    const parts = path.split("/").filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const folder = `/${parts.slice(0, i).join("/")}`;
      if (!server.files.has(folder)) server.files.set(folder, folderEntry());
    }
  };
  const parentOf = (p) => p.slice(0, p.lastIndexOf("/"));

  return {
    provider: createNextcloudProvider(),
    makeProvider: (options) => createNextcloudProvider(options),
    seedFolder: (path) => ensureFolders(path),
    seed: (path, content) => {
      ensureFolders(parentOf(path));
      server.files.set(path, {
        content,
        etag: server._generateEtag(),
        mtime: new Date(),
      });
    },
    stored: (path) => {
      const file = server.files.get(path);
      return file && !file.isCollection ? file.content : null;
    },
    storedBytes: (path) => {
      const file = server.files.get(path);
      if (!file || file.isCollection) return null;
      return file.bytes ?? new TextEncoder().encode(file.content);
    },
    has: (path) => server.files.has(path),
    // Failures go to PUTs only: the first request of a provider can be an
    // unrelated lookup (the user ID), and the contract only injects write failures
    failNextWrite: ({ status, retryAfter }) =>
      server.failNext({ method: "PUT", status, retryAfter }),
    failEveryWrite: ({ status, retryAfter }) =>
      server.failEvery({ method: "PUT", status, retryAfter }),
    clearFaults: () => server.clearFaults(),
    setPageSize: () => {}, // WebDAV answers a PROPFIND in one piece
    requestCount: () => server.requests.length,
    signOut: async () => {
      secrets.clear();
      dropCredentialsCache();
    },
  };
}

describeProviderContract("nextcloud", createHarness, { describe, it, beforeEach, afterEach });
