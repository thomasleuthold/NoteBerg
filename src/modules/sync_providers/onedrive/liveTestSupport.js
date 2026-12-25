/**
 * Test support for running the OneDrive provider against the REAL service (Node
 * only; used by scripts/onedrive-live-login.mjs and onedriveProvider.live.test.js).
 *
 * The login lives in a JSON file (a keystore for the token store), so that a
 * sign-in done once by hand can be reused by later test runs. Microsoft rotates the
 * refresh token on every refresh; the file is rewritten each time, so keep using
 * the same file.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createMicrosoftAuth } from "../oauth/microsoftAuth.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createTokenStore } from "../oauth/tokenStore.js";

/** A keystore kept in a JSON file: { key: value }. */
export function fileKeystore(path) {
  const read = () => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
  return {
    get: async (key) => read()[key] ?? null,
    save: async (key, value) => {
      const all = read();
      all[key] = value;
      writeFileSync(path, JSON.stringify(all, null, 2));
    },
    remove: async (key) => {
      const all = read();
      delete all[key];
      writeFileSync(path, JSON.stringify(all, null, 2));
    },
  };
}

/** Node's fetch, without the Origin header the app's HTTP plugin would also have removed. */
export function nodeHttp(fetchImpl = globalThis.fetch) {
  return (url, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    for (const key of Object.keys(headers)) if (key.toLowerCase() === "origin") delete headers[key];
    return fetchImpl(url, { ...init, headers });
  };
}

/**
 * A token store and sign-in over the real Microsoft endpoints, backed by a file.
 * @param {string} tokenFile
 * @param {{ clientId?: string, authority?: string }} [config]
 */
export function createLiveSession(tokenFile, config = {}) {
  const http = nodeHttp();
  let auth;
  const tokenStore = createTokenStore({
    storageKey: "onedrive_session",
    secrets: createChunkedSecrets(fileKeystore(tokenFile)),
    refreshTokens: (refreshToken) => auth.refreshTokens(refreshToken),
  });
  auth = createMicrosoftAuth({ http, store: tokenStore, config });
  return { http, tokenStore, auth };
}
