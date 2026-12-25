/**
 * Test support, not a test: a signed-in OneDrive provider over the Graph mock, in
 * the shape the provider contract (../__contract__/providerContract.js) expects.
 *
 * It imports the Tauri HTTP plugin, so the test file that uses it must mock it:
 *   vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
 */
import { fetch } from "@tauri-apps/plugin-http";
import { vi } from "vitest";
import { MockGraphServer, wireGraphServer } from "../../__fixtures__/mockGraphServer.js";
import { createMicrosoftAuth } from "../oauth/microsoftAuth.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createTokenStore } from "../oauth/tokenStore.js";
import { noOriginFetch } from "./http.js";
import { createOneDriveProvider } from "./onedriveProvider.js";

export async function createGraphHarness() {
  vi.clearAllMocks();
  const server = new MockGraphServer();
  wireGraphServer(fetch, server);
  const http = noOriginFetch(fetch);

  const keystore = new Map();
  let auth;
  const tokenStore = createTokenStore({
    storageKey: "onedrive",
    secrets: createChunkedSecrets({
      get: async (k) => keystore.get(k) ?? null,
      save: async (k, v) => void keystore.set(k, v),
      remove: async (k) => void keystore.delete(k),
    }),
    refreshTokens: (token) => auth.refreshTokens(token),
  });
  auth = createMicrosoftAuth({ http, store: tokenStore });
  const tokens = server.issueTokens();
  await tokenStore.setSession({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresInSeconds: 3599,
    account: { id: "acct-1", name: "Test User", email: "test.user@example.com" },
  });

  const makeProvider = (options = {}) =>
    createOneDriveProvider({ http, tokenStore, retryDelayMs: 0, ...options });

  return {
    server,
    tokenStore,
    provider: makeProvider(),
    makeProvider,
    seedFolder: (path) => server.seedFolder(path),
    seed: (path, content) => server.seed(path, content),
    stored: (path) => server.files.get(path)?.content ?? null,
    storedBytes: (path) => server.bytesOf(path),
    has: (path) => server.has(path),
    failNextWrite: ({ status, retryAfter }) =>
      server.failNext({ method: "PUT", status, retryAfter }),
    failEveryWrite: ({ status, retryAfter }) =>
      server.failEvery({ method: "PUT", status, retryAfter }),
    clearFaults: () => server.clearFaults(),
    setPageSize: (n) => server.setPageSize(n),
    requestCount: () => server.requests.length,
    signOut: () => tokenStore.signOut(),
  };
}
