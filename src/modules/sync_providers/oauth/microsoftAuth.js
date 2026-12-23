/**
 * Sign in to a Microsoft account (OneDrive) with the OAuth authorization-code
 * flow and PKCE. A public client: the app holds no secret.
 *
 * This file knows the protocol. It does not know how a browser is opened or how
 * the redirect comes back (a loopback port on Windows, a custom scheme on
 * Android): the caller passes `receiver` and `openBrowser`. Tokens are kept by
 * the token store.
 */

import { challengeS256, randomState, randomVerifier } from "./pkce.js";
import { AuthError } from "./tokenStore.js";

export const MICROSOFT_DEFAULTS = Object.freeze({
  // The registration "NoteBerg" (public client, personal accounts; see
  // documentation/sync_architecture.md, Authentication). A client ID is not a
  // secret.
  clientId: "7660dd53-859a-4bbf-837b-e74f1ef2454b",
  // "consumers": personal Microsoft accounts. A work tenant ID or "organizations"
  // is for a registration of one's own (bring your own).
  authority: "consumers",
  scope: "Files.ReadWrite.AppFolder offline_access User.Read",
});

/** A sign-in started longer ago than this is not resumed. */
const PENDING_MAX_AGE_MS = 15 * 60_000;

const LOGIN = "https://login.microsoftonline.com";
const GRAPH = "https://graph.microsoft.com/v1.0";

/**
 * @param {object} options
 * @param {(url: string, init?: object) => Promise<Response>} options.http  must not send an Origin header
 * @param {ReturnType<import("./tokenStore.js").createTokenStore>} options.store
 * @param {{ clientId?: string, authority?: string }} [options.config]
 * @param {{ get(): Promise<object|null>, set(v: object): Promise<void>, clear(): Promise<void> }} [options.pendingStore]
 *   keeps a started sign-in (verifier, state) so that it can be finished by a NEW
 *   process: on Android the app can be killed while the browser is open, and the
 *   redirect then starts it again (see resumeSignIn)
 * @param {() => number} [options.now]
 */
export function createMicrosoftAuth({
  http,
  store,
  config = {},
  pendingStore = null,
  now = Date.now,
}) {
  const clientId = config.clientId || MICROSOFT_DEFAULTS.clientId;
  const authority = config.authority || MICROSOFT_DEFAULTS.authority;
  const scope = MICROSOFT_DEFAULTS.scope;
  const endpoint = (name) => `${LOGIN}/${authority}/oauth2/v2.0/${name}`;

  async function postToken(params) {
    const response = await http(endpoint("token"), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, ...params }).toString(),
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

  async function fetchAccount(accessToken) {
    try {
      const response = await http(`${GRAPH}/me`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) return { id: null, name: "OneDrive", email: null };
      const me = await response.json();
      return {
        id: me.id ?? null,
        name: me.displayName ?? me.userPrincipalName ?? "OneDrive",
        email: me.mail ?? me.userPrincipalName ?? null,
      };
    } catch {
      // The sign-in worked; only the label is missing
      return { id: null, name: "OneDrive", email: null };
    }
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
      scope,
    });
    if (!tokens.refresh_token) {
      throw new AuthError(
        "no_refresh_token",
        "Microsoft did not allow lasting access (offline_access). Check the app registration.",
      );
    }
    const account = await fetchAccount(tokens.access_token);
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
    authority,

    buildAuthorizeUrl({ redirectUri, challenge, state }) {
      return `${endpoint("authorize")}?${new URLSearchParams({
        client_id: clientId,
        response_type: "code",
        redirect_uri: redirectUri,
        response_mode: "query",
        scope,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state,
        prompt: "select_account",
      })}`;
    },

    /** Used by the token store to renew the access token. Rejects with `code: "invalid_grant"` when the refresh token is no longer valid. */
    refreshTokens(refreshToken) {
      return postToken({ grant_type: "refresh_token", refresh_token: refreshToken, scope });
    },

    fetchAccount,

    /**
     * Sign in. Resolves with the account once the session is stored.
     * @param {object} options
     * @param {{ redirectUri: string, wait: () => Promise<string> }} options.receiver
     *   `wait()` resolves with the full redirect URL, or rejects (timeout, cancel)
     * @param {(url: string) => Promise<void>} options.openBrowser
     */
    async signIn({ receiver, openBrowser }) {
      const verifier = randomVerifier();
      const state = randomState();
      const redirectUri = receiver.redirectUri;
      const url = this.buildAuthorizeUrl({
        redirectUri,
        challenge: await challengeS256(verifier),
        state,
      });

      // Kept for a new process to finish the sign-in, should this one be killed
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
