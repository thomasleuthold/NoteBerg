/**
 * The OAuth session of one provider.
 *
 * - The refresh token and the account (name, email) live in the OS keystore,
 *   through chunked secrets. The access token lives in memory only: it lasts an
 *   hour and can always be had again.
 * - Microsoft ROTATES the refresh token on every refresh. The new one is saved
 *   before the new access token is used; if saving fails, nothing is used and
 *   the old refresh token is still what is stored.
 * - One refresh runs at a time, however many requests ask for a token.
 * - A refresh the server rejects for good (`invalid_grant`) means the user has to
 *   sign in again. Anything else (no network, a server error) keeps the session.
 */

/** Refresh this long before the access token expires. */
const EXPIRY_MARGIN_MS = 60_000;

export class AuthError extends Error {
  /** @param {"not_signed_in"|"reauth_required"} code */
  constructor(code, message) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

/**
 * @param {object} options
 * @param {string} options.storageKey  keystore key of the persisted session
 * @param {{ get, save, remove }} options.secrets  chunked secrets (secureChunks.js)
 * @param {(refreshToken: string) => Promise<{access_token: string, refresh_token?: string,
 *   expires_in: number}>} options.refreshTokens  asks the identity provider; rejects with
 *   `error.code === "invalid_grant"` when the refresh token is no longer valid
 * @param {() => number} [options.now]
 */
export function createTokenStore({ storageKey, secrets, refreshTokens, now = Date.now }) {
  /** @type {{refreshToken: string|null, account: object|null, needsReauth: boolean}|null} */
  let persisted = null;
  let accessToken = null;
  let expiresAt = 0;
  let inFlight = null;
  let generation = 0;

  async function load() {
    if (persisted) return persisted;
    const raw = await secrets.get(storageKey);
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    persisted = {
      refreshToken: parsed?.refreshToken ?? null,
      account: parsed?.account ?? null,
      needsReauth: Boolean(parsed?.needsReauth),
    };
    return persisted;
  }

  // Keystore writes run one at a time, so a stale refresh can never land after a
  // signOut()/setSession() that came later.
  let writeChain = Promise.resolve();
  function serialized(fn) {
    const run = writeChain.then(fn, fn);
    writeChain = run.catch(() => {});
    return run;
  }

  /**
   * @param {object} next
   * @param {number|null} [gen]  when given, nothing is written if the session changed since
   * @returns {Promise<boolean>} false when the write was skipped as stale
   */
  function persist(next, gen = null) {
    return serialized(async () => {
      if (gen !== null && gen !== generation) return false;
      await secrets.save(storageKey, JSON.stringify(next));
      if (gen !== null && gen !== generation) return false;
      persisted = next;
      return true;
    });
  }

  function useAccessToken(token, expiresInSeconds) {
    accessToken = token;
    expiresAt = now() + expiresInSeconds * 1000;
  }

  async function refresh() {
    const gen = generation;
    const state = await load();
    let response;
    try {
      response = await refreshTokens(state.refreshToken);
    } catch (error) {
      if (gen !== generation) {
        throw new AuthError("not_signed_in", "Not authenticated");
      }
      if (error?.code === "invalid_grant") {
        accessToken = null;
        const saved = await persist(
          { refreshToken: null, account: state.account, needsReauth: true },
          gen,
        );
        if (!saved) throw new AuthError("not_signed_in", "Not authenticated");
        throw new AuthError("reauth_required", "Sign in again: the sign-in has expired");
      }
      throw error;
    }
    if (gen !== generation) {
      throw new AuthError("not_signed_in", "Not authenticated");
    }
    // Save the rotated refresh token before anything uses the new access token
    const saved = await persist(
      {
        refreshToken: response.refresh_token ?? state.refreshToken,
        account: state.account,
        needsReauth: false,
      },
      gen,
    );
    if (!saved) throw new AuthError("not_signed_in", "Not authenticated");
    useAccessToken(response.access_token, response.expires_in);
    return accessToken;
  }

  return {
    /** Start a session after a successful sign-in. */
    async setSession({ accessToken: token, refreshToken, expiresInSeconds, account }) {
      generation++;
      inFlight = null;
      await persist({ refreshToken, account: account ?? null, needsReauth: false }, generation);
      useAccessToken(token, expiresInSeconds);
    },

    async isSignedIn() {
      return Boolean((await load()).refreshToken);
    },

    /** True when the server turned the refresh token down: only a new sign-in helps. */
    async needsReauth() {
      return (await load()).needsReauth;
    },

    async getAccount() {
      return (await load()).account;
    },

    /**
     * A valid access token, refreshed when it is about to expire.
     * @param {{ forceRefresh?: boolean }} [options]  after a 401 the cached token is not trusted
     */
    async getAccessToken({ forceRefresh = false } = {}) {
      const state = await load();
      if (!state.refreshToken) {
        if (state.needsReauth) {
          throw new AuthError("reauth_required", "Sign in again: the sign-in has expired");
        }
        throw new AuthError("not_signed_in", "Not authenticated");
      }
      if (!forceRefresh && accessToken && expiresAt - EXPIRY_MARGIN_MS > now()) return accessToken;
      if (!inFlight) {
        const run = refresh().finally(() => {
          if (inFlight === run) inFlight = null;
        });
        inFlight = run;
      }
      return inFlight;
    },

    /** Forget the session: the keystore entries and the access token. */
    async signOut() {
      generation++;
      inFlight = null;
      accessToken = null;
      expiresAt = 0;
      persisted = { refreshToken: null, account: null, needsReauth: false };
      await serialized(() => secrets.remove(storageKey));
    },
  };
}
