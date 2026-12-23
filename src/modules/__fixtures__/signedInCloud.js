/**
 * A signed-in OneDrive or Google Drive account against its mock server, for tests
 * that sync through the real provider code. `fetch` is the mocked
 * `@tauri-apps/plugin-http` fetch of the calling test file.
 */

import { createGoogleAuth } from "../sync_providers/oauth/googleAuth.js";
import { createMicrosoftAuth } from "../sync_providers/oauth/microsoftAuth.js";
import { createChunkedSecrets } from "../sync_providers/oauth/secureChunks.js";
import { createTokenStore } from "../sync_providers/oauth/tokenStore.js";
import { noOriginFetch } from "../sync_providers/onedrive/http.js";
import { DEFAULT_CLIENTS, MockDriveServer, wireDriveServer } from "./mockDriveServer.js";
import { MockGraphServer, wireGraphServer } from "./mockGraphServer.js";

/** @returns {Promise<{server: MockGraphServer, http: Function, tokenStore: object}>} */
export async function signedInOneDrive(fetch) {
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
  });
  return { server, http, tokenStore };
}

/** @returns {Promise<{server: MockDriveServer, http: Function, tokenStore: object}>} */
export async function signedInGoogleDrive(fetch) {
  const server = new MockDriveServer();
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
  });
  return { server, http, tokenStore };
}
