/**
 * Sign in to a Google account (Drive) with the OAuth authorization-code flow and
 * PKCE, for the app data folder only (scope `drive.appdata`).
 *
 * Differences from Microsoft (microsoftAuth.js), all found in Google's documentation:
 *  - Two clients in one Cloud project: a Desktop client (loopback redirect; Google
 *    wants its client secret in the token request, it is not confidential) and an
 *    Android client (no secret). Which one is used follows the platform.
 *  - Refresh tokens do not rotate: a refresh answers no new refresh token.
 *  - A refresh token is only issued with `access_type=offline` and a consent
 *    screen (`prompt=consent`).
 *  - The user may leave a scope unticked: the answer says which scopes were
 *    granted, and a sign-in without the Drive scope is refused here, not later.
 *  - While the consent screen is in Testing status a refresh token dies after
 *    7 days (`invalid_grant`): the token store turns that into "sign in again".
 *
 * Like microsoftAuth.js this knows the protocol only: the caller passes the
 * receiver (how the redirect comes back) and `openBrowser`.
 */

import { GOOGLE_ANDROID_CLIENT_ID, GOOGLE_DESKTOP_CLIENT_ID } from "./googleClients.js";
import { challengeS256, randomState, randomVerifier } from "./pkce.js";
import { AuthError } from "./tokenStore.js";

export const GOOGLE_SCOPE_APPDATA = "https://www.googleapis.com/auth/drive.appdata";

// The Desktop client's secret is not in the repository: the build embeds it from the file
// secrets/google-desktop-client.json (vite.config.js, src/build/googleClientSecret.js). Plain Node
// (the live-test scripts) has no import.meta.env and passes its own client.
const BUILT_IN_DESKTOP_SECRET =
  (typeof import.meta.env === "undefined"
    ? ""
    : import.meta.env.VITE_GOOGLE_DESKTOP_CLIENT_SECRET) ?? "";

export const GOOGLE_DEFAULTS = Object.freeze({
  scope: `${GOOGLE_SCOPE_APPDATA} openid email profile`,
  // The two clients of the Cloud project "noteberg" (googleClients.js)
  clients: Object.freeze({
    desktop: Object.freeze({
      clientId: GOOGLE_DESKTOP_CLIENT_ID,
      clientSecret: BUILT_IN_DESKTOP_SECRET,
    }),
    android: Object.freeze({ clientId: GOOGLE_ANDROID_CLIENT_ID, clientSecret: "" }),
  }),
});

/** A sign-in started longer ago than this is not resumed. */
const PENDING_MAX_AGE_MS = 15 * 60_000;

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";

function decodeIdToken(idToken) {
  try {
    const payload = idToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/**
 * @param {object} options
 * @param {(url: string, init?: object) => Promise<Response>} options.http
 * @param {ReturnType<import("./tokenStore.js").createTokenStore>} options.store
 * @param {"desktop"|"android"} [options.platform]  picks the client
 * @param {{ clientId: string, clientSecret?: string }} [options.client]  replaces the built-in client of the platform
 * @param {{ get(): Promise<object|null>, set(v: object): Promise<void>, clear(): Promise<void> }} [options.pendingStore]
 *   keeps a started sign-in so that a NEW process can finish it (Android may kill the app while the browser is open)
 * @param {() => number} [options.now]
 */
export function createGoogleAuth({
  http,
  store,
  platform = "desktop",
  client = null,
  pendingStore = null,
  now = Date.now,
}) {
  const { clientId, clientSecret } = client ?? GOOGLE_DEFAULTS.clients[platform];
  const scope = GOOGLE_DEFAULTS.scope;

  async function postToken(params) {
    const response = await http(TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        ...params,
      }).toString(),
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      const error = new Error(body?.error_description || body?.error || `HTTP ${response.status}`);
      error.code = body?.error ?? "token_error";
      error.status = response.status;
      throw error;
    }
    return body;
  }

  /** The account for the settings screen, from the id_token the sign-in answers with. */
  function accountOf(tokens) {
    const claims = tokens.id_token ? decodeIdToken(tokens.id_token) : null;
    return {
      id: claims?.sub ?? null,
      name: claims?.name ?? claims?.email ?? "Google Drive",
      email: claims?.email ?? null,
    };
  }

  /** The part of the sign-in after the browser: check the redirect, exchange the code, store the session. */
  async function complete({ redirectUrl, verifier, state, redirectUri }) {
    const params = new URL(redirectUrl).searchParams;
    if (params.get("state") !== state) {
      throw new AuthError("state_mismatch", "The sign-in answer does not belong to this sign-in");
    }
    const error = params.get("error");
    if (error) {
      throw new AuthError(
        error === "access_denied" ? "cancelled" : error,
        params.get("error_description") || error,
      );
    }
    const code = params.get("code");
    if (!code) throw new AuthError("invalid_response", "The sign-in answer has no code");

    const tokens = await postToken({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    // The user can untick the Drive permission on Google's consent screen
    if (!(tokens.scope ?? "").split(/\s+/).includes(GOOGLE_SCOPE_APPDATA)) {
      throw new AuthError(
        "scope_missing",
        "Google Drive access was not granted. Sign in again and allow NoteBerg to use its Drive storage.",
      );
    }
    if (!tokens.refresh_token) {
      throw new AuthError(
        "no_refresh_token",
        "Google did not allow lasting access. Sign in again and confirm the permissions.",
      );
    }
    const account = accountOf(tokens);
    await store.setSession({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresInSeconds: tokens.expires_in,
      account,
    });
    return account;
  }

  return {
    clientId,

    buildAuthorizeUrl({ redirectUri, challenge, state }) {
      return `${AUTHORIZE}?${new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirectUri,
        scope,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        // A refresh token is only issued for offline access with an explicit consent
        access_type: "offline",
        prompt: "select_account consent",
      })}`;
    },

    /** Used by the token store to renew the access token. Rejects with `code: "invalid_grant"` when the refresh token is no longer valid. */
    refreshTokens(refreshToken) {
      return postToken({ grant_type: "refresh_token", refresh_token: refreshToken });
    },

    /**
     * Sign in. Resolves with the account once the session is stored.
     * @param {object} options
     * @param {{ redirectUri: string, wait: () => Promise<string> }} options.receiver
     * @param {(url: string) => Promise<void>} options.openBrowser
     */
    async signIn({ receiver, openBrowser }) {
      // Google wants the Desktop client's secret; a build made without it cannot sign in
      if (platform === "desktop" && !clientSecret) {
        throw new AuthError(
          "not_configured",
          "This build of NoteBerg cannot sign in to Google Drive: the Desktop client secret was not supplied when it was built.",
        );
      }
      const verifier = randomVerifier();
      const state = randomState();
      const redirectUri = receiver.redirectUri;
      const url = this.buildAuthorizeUrl({
        redirectUri,
        challenge: await challengeS256(verifier),
        state,
      });

      await pendingStore?.set({ verifier, state, redirectUri, startedAt: now() });
      try {
        // Listen first: the redirect can arrive the moment the user approves
        const redirected = receiver.wait(state);
        redirected.catch(() => {}); // a failure is reported below, not twice
        await openBrowser(url);
        return await complete({ redirectUrl: await redirected, verifier, state, redirectUri });
      } finally {
        await pendingStore?.clear();
      }
    },

    /**
     * The app was started by the sign-in redirect (Android killed it while the
     * browser was open): finish the sign-in that was pending.
     * @param {string} redirectUrl
     * @returns {Promise<object|null>} the account, or null when no recent sign-in was pending
     */
    async resumeSignIn(redirectUrl) {
      const pending = await pendingStore?.get();
      if (!pending) return null;
      if (now() - pending.startedAt > PENDING_MAX_AGE_MS) {
        await pendingStore.clear();
        return null;
      }
      try {
        return await complete({ redirectUrl, ...pending });
      } finally {
        await pendingStore.clear();
      }
    },
  };
}
