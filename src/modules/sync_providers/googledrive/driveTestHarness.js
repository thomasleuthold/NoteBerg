/**
 * Test support, not a test: a signed-in Google Drive provider over the Drive mock,
 * in the shape the provider contract (../__contract__/providerContract.js) expects.
 *
 * It imports the Tauri HTTP plugin, so the test file that uses it must mock it:
 *   vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
 */
import { fetch } from "@tauri-apps/plugin-http";
import { vi } from "vitest";
import {
  DEFAULT_CLIENTS,
  MockDriveServer,
  wireDriveServer,
} from "../../__fixtures__/mockDriveServer.js";
import { createGoogleAuth } from "../oauth/googleAuth.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createTokenStore } from "../oauth/tokenStore.js";
import { noOriginFetch } from "../onedrive/http.js";
import { createDriveProvider } from "./driveProvider.js";

const UPLOADS = "/upload/drive/v3/files";

export async function createDriveHarness({ serverOptions = {} } = {}) {
  vi.clearAllMocks();
  const clock = { t: Date.UTC(2026, 10, 26, 12, 0, 0) };
  // A clock that moves on its own would make the listing lag untestable; this one only
  // moves when a test moves it
  const server = new MockDriveServer({ now: () => clock.t, ...serverOptions });
  wireDriveServer(fetch, server);
  const http = noOriginFetch(fetch);

  const keystore = new Map();
  let auth;
  const tokenStore = createTokenStore({
    storageKey: "googledrive",
    secrets: createChunkedSecrets({
      get: async (k) => keystore.get(k) ?? null,
      save: async (k, v) => void keystore.set(k, v),
      remove: async (k) => void keystore.delete(k),
    }),
    refreshTokens: (token) => auth.refreshTokens(token),
    now: () => clock.t,
  });
  auth = createGoogleAuth({
    http,
    store: tokenStore,
    client: { clientId: DEFAULT_CLIENTS.desktop.id, clientSecret: DEFAULT_CLIENTS.desktop.secret },
  });
  const tokens = server.issueTokens();
  await tokenStore.setSession({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresInSeconds: 3599,
    account: { id: server.account.sub, name: "Test User", email: server.account.email },
  });

  const makeProvider = (options = {}) =>
    createDriveProvider({ http, tokenStore, retryDelayMs: 0, now: () => clock.t, ...options });

  return {
    server,
    clock,
    tokenStore,
    auth,
    provider: makeProvider(),
    makeProvider,
    seedFolder: (path) => server.seedFolder(path),
    seed: (path, content) => server.seed(path, content),
    stored: (path) => server.files.get(path)?.content ?? null,
    storedBytes: (path) => server.bytesOf(path),
    has: (path) => server.has(path),
    failNextWrite: ({ status, retryAfter }) =>
      server.failNext({ pathMatch: UPLOADS, status, retryAfter }),
    failEveryWrite: ({ status, retryAfter }) =>
      server.failEvery({ pathMatch: UPLOADS, status, retryAfter }),
    clearFaults: () => server.clearFaults(),
    setPageSize: (n) => server.setPageSize(n),
    requestCount: () => server.requests.length,
    signOut: () => tokenStore.signOut(),
  };
}
