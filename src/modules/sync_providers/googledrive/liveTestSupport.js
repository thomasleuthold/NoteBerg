/**
 * Test support for running the Google Drive provider against the REAL Google Drive
 * (Node only; used by scripts/google-live-login.mjs and driveProvider.live.test.js).
 *
 * The login lives in a JSON file (a keystore for the token store), so that a
 * sign-in done once by hand can be reused by later runs. Google does not rotate
 * refresh tokens, so the file stays valid until the consent screen's Testing
 * status expires it (7 days) or the user withdraws the access.
 *
 * The Desktop client's secret is not in version control. It is read, in this order, from:
 *   GOOGLE_CLIENT_JSON=<path to the client's JSON from the Cloud Console>
 *   GOOGLE_DESKTOP_CLIENT_SECRET=<the secret itself>
 *   secrets/google-desktop-client.json  (git-ignored; the file the app build reads as well)
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GOOGLE_SECRET_FILE } from "../../../build/googleClientSecret.js";
import { createGoogleAuth, GOOGLE_DEFAULTS } from "../oauth/googleAuth.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createTokenStore } from "../oauth/tokenStore.js";
import { fileKeystore, nodeHttp } from "../onedrive/liveTestSupport.js";

/**
 * The Desktop client to sign in with: the built-in client ID and the secret from the environment.
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ clientId: string, clientSecret: string }}
 */
export function desktopClientFromEnv(env = process.env) {
  const repoFile = resolve(process.cwd(), GOOGLE_SECRET_FILE);
  const path = env.GOOGLE_CLIENT_JSON || (existsSync(repoFile) ? repoFile : null);
  if (path) {
    const file = JSON.parse(readFileSync(path, "utf8"));
    const client = file.installed ?? file.web;
    if (!client?.client_id || !client?.client_secret) {
      throw new Error(`${path} has no installed client with a secret`);
    }
    return { clientId: client.client_id, clientSecret: client.client_secret };
  }
  const clientSecret = env.GOOGLE_DESKTOP_CLIENT_SECRET;
  if (!clientSecret) {
    throw new Error(
      `The Desktop client's secret is needed: put the client's JSON at ${GOOGLE_SECRET_FILE}, or set GOOGLE_CLIENT_JSON (its path) or GOOGLE_DESKTOP_CLIENT_SECRET`,
    );
  }
  return { clientId: GOOGLE_DEFAULTS.clients.desktop.clientId, clientSecret };
}

/**
 * A token store and sign-in over the real Google endpoints, backed by a file.
 * @param {string} tokenFile
 * @param {{ client?: { clientId: string, clientSecret: string } }} [options]
 */
export function createGoogleLiveSession(tokenFile, { client = desktopClientFromEnv() } = {}) {
  const http = nodeHttp();
  let auth;
  const tokenStore = createTokenStore({
    storageKey: "googledrive_session",
    secrets: createChunkedSecrets(fileKeystore(tokenFile)),
    refreshTokens: (refreshToken) => auth.refreshTokens(refreshToken),
  });
  auth = createGoogleAuth({ http, store: tokenStore, platform: "desktop", client });
  return { http, tokenStore, auth, client };
}
