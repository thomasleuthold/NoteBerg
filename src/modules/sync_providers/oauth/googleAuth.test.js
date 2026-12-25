/**
 * Sign-in to Google against the Drive mock's OAuth endpoints. The mock models what
 * Google documents (see mockDriveServer.js); these tests pin what the app needs of
 * it: the right client per platform, the offline-access request, a refusal of a
 * sign-in without the Drive permission, tokens that do not rotate.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CLIENTS,
  MockDriveServer,
  SCOPE_APPDATA,
} from "../../__fixtures__/mockDriveServer.js";
import { createGoogleAuth, GOOGLE_DEFAULTS } from "./googleAuth.js";
import { createChunkedSecrets } from "./secureChunks.js";
import { createTokenStore } from "./tokenStore.js";

const LOOPBACK = "http://localhost:53682";
const ANDROID_REDIRECT =
  "com.googleusercontent.apps.322315681991-c66l5jmofqcaciabebinm0t3d2h73o0b:/oauth2redirect";

function setup({ platform = "desktop", http: wrapHttp } = {}) {
  const clock = { t: Date.UTC(2026, 10, 26, 12, 0, 0) };
  const server = new MockDriveServer({ now: () => clock.t });
  const baseHttp = (url, init) => server.handle(url, init);
  const http = wrapHttp ? wrapHttp(baseHttp) : baseHttp;

  const keystore = new Map();
  let auth;
  const store = createTokenStore({
    storageKey: "google",
    secrets: createChunkedSecrets({
      get: async (k) => keystore.get(k) ?? null,
      save: async (k, v) => void keystore.set(k, v),
      remove: async (k) => void keystore.delete(k),
    }),
    refreshTokens: (token) => auth.refreshTokens(token),
    now: () => clock.t,
  });
  const client = {
    clientId: DEFAULT_CLIENTS[platform].id,
    clientSecret: DEFAULT_CLIENTS[platform].secret ?? "",
  };
  let pending = null;
  const pendingStore = {
    keep: false, // a killed app does not get to clear it
    get: async () => pending,
    set: async (v) => {
      pending = v;
    },
    clear: async () => {
      if (!pendingStore.keep) pending = null;
    },
  };
  auth = createGoogleAuth({ http, store, platform, client, pendingStore, now: () => clock.t });

  /** A browser that shows Google's page and follows the answer back to the receiver. */
  function browser({ redirectUri, mangle } = {}) {
    let deliver;
    let fail;
    const opened = [];
    const receiver = {
      redirectUri: redirectUri ?? (platform === "android" ? ANDROID_REDIRECT : LOOPBACK),
      wait: () =>
        new Promise((resolve, reject) => {
          deliver = resolve;
          fail = reject;
        }),
    };
    const openBrowser = async (url) => {
      opened.push(url);
      const answer = server.authorize(url);
      if (answer.error) fail(new Error(answer.error));
      else deliver(mangle ? mangle(answer.redirectUrl) : answer.redirectUrl);
    };
    return { receiver, openBrowser, opened };
  }

  const tokenRequests = () => server.requests.filter((r) => r.host === "oauth2.googleapis.com");
  return {
    server,
    clock,
    auth,
    store,
    pendingStore,
    browser,
    tokenRequests,
    makeAuth: () =>
      createGoogleAuth({ http, store, platform, client, pendingStore, now: () => clock.t }),
  };
}

describe("Google sign-in (desktop)", () => {
  it("asks for offline access with a consent screen, PKCE (S256) and the Drive app data scope", async () => {
    const { auth, browser } = setup();
    const b = browser();
    await auth.signIn(b);
    const url = new URL(b.opened[0]);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = url.searchParams;
    expect(p.get("client_id")).toBe(DEFAULT_CLIENTS.desktop.id);
    expect(p.get("response_type")).toBe("code");
    expect(p.get("access_type")).toBe("offline");
    expect(p.get("prompt")).toContain("consent");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("code_challenge")).toBeTruthy();
    expect(p.get("redirect_uri")).toBe(LOOPBACK);
    expect(p.get("scope").split(" ")).toContain(SCOPE_APPDATA);
    expect(p.get("scope")).not.toMatch(/auth\/drive(\s|$)/); // never the whole Drive
  });

  it("stores the session with the account from the id token, and sends the client secret with the code", async () => {
    const { auth, browser, store, tokenRequests } = setup();
    const account = await auth.signIn(browser());
    expect(account).toEqual({
      id: "108765432109876543210",
      name: "Test User",
      email: "test.user@gmail.com",
    });
    expect(await store.isSignedIn()).toBe(true);
    expect(await store.getAccount()).toEqual(account);
    const body = new URLSearchParams(tokenRequests()[0].body);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_secret")).toBe(DEFAULT_CLIENTS.desktop.secret);
    expect(body.get("code_verifier")).toBeTruthy();
  });

  it("gives the token store an access token that works with the API", async () => {
    const { auth, browser, store, server } = setup();
    await auth.signIn(browser());
    const token = await store.getAccessToken();
    const about = await server.handle("https://www.googleapis.com/drive/v3/about?fields=user", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(about.status).toBe(200);
  });

  it("is cancelled when the user declines on the consent screen", async () => {
    const { auth, browser, server, store } = setup();
    server.declineNextConsent();
    await expect(auth.signIn(browser())).rejects.toMatchObject({ code: "cancelled" });
    expect(await store.isSignedIn()).toBe(false);
  });

  it("is refused, and stores nothing, when the user unticked the Drive permission", async () => {
    const { auth, browser, server, store } = setup();
    server.grantOnly(["openid", "email", "profile"]);
    await expect(auth.signIn(browser())).rejects.toMatchObject({ code: "scope_missing" });
    expect(await store.isSignedIn()).toBe(false);
  });

  it("is refused when the answer belongs to another sign-in (state)", async () => {
    const { auth, browser } = setup();
    const b = browser({
      mangle: (url) => {
        const u = new URL(url);
        u.searchParams.set("state", "someone-elses");
        return u.toString();
      },
    });
    await expect(auth.signIn(b)).rejects.toMatchObject({ code: "state_mismatch" });
  });

  it("is refused when Google issues no refresh token (no lasting access)", async () => {
    const { auth, browser, store } = setup({
      http: (http) => async (url, init) => {
        const response = await http(url, init);
        if (!String(url).includes("/token") || !response.ok) return response;
        const body = await response.json();
        delete body.refresh_token;
        return { ok: true, status: 200, json: async () => body };
      },
    });
    await expect(auth.signIn(browser())).rejects.toMatchObject({ code: "no_refresh_token" });
    expect(await store.isSignedIn()).toBe(false);
  });

  it("surfaces an error page of Google (not a test user) as an error, nothing stored", async () => {
    const { auth, browser, server, store } = setup();
    server.testUsers.clear();
    await expect(auth.signIn(browser())).rejects.toThrow(/access_denied/);
    expect(await store.isSignedIn()).toBe(false);
  });
});

describe("Google sign-in without the Desktop client secret", () => {
  it("refuses to start, with a clear message, instead of failing at Google with invalid_client", async () => {
    const t = setup();
    const auth = createGoogleAuth({
      http: (url, init) => t.server.handle(url, init),
      store: t.store,
      platform: "desktop",
      client: { clientId: DEFAULT_CLIENTS.desktop.id, clientSecret: "" },
    });
    const b = t.browser();
    await expect(auth.signIn(b)).rejects.toMatchObject({ code: "not_configured" });
    expect(b.opened).toEqual([]); // no browser was opened for nothing
    expect(t.tokenRequests()).toEqual([]);
    expect(await t.store.isSignedIn()).toBe(false);
  });

  it("does not need one on Android", async () => {
    const t = setup({ platform: "android" });
    await expect(t.auth.signIn(t.browser())).resolves.toBeTruthy();
  });
});

describe("Google sign-in (Android)", () => {
  it("uses the Android client and its reverse-client-ID redirect, and sends no client secret", async () => {
    const { auth, browser, tokenRequests } = setup({ platform: "android" });
    const b = browser();
    await auth.signIn(b);
    const url = new URL(b.opened[0]);
    expect(url.searchParams.get("client_id")).toBe(DEFAULT_CLIENTS.android.id);
    expect(url.searchParams.get("redirect_uri")).toBe(ANDROID_REDIRECT);
    expect(new URLSearchParams(tokenRequests()[0].body).has("client_secret")).toBe(false);
  });

  /** Start a sign-in in a process that then dies: only the browser address and the kept pending sign-in remain. */
  async function startAndDie(t) {
    t.pendingStore.keep = true; // the first process dies before it can clear anything
    let opened = null;
    const receiver = { redirectUri: ANDROID_REDIRECT, wait: () => new Promise(() => {}) };
    t.auth
      .signIn({
        receiver,
        openBrowser: async (url) => {
          opened = url;
        },
      })
      .catch(() => {});
    await vi.waitFor(() => expect(opened).toBeTruthy());
    t.pendingStore.keep = false;
    return t.server.authorize(opened).redirectUrl; // what the user's approval sends Android back with
  }

  it("finishes a sign-in in a new process after Android killed the app while the browser was open", async () => {
    const t = setup({ platform: "android" });
    const redirectUrl = await startAndDie(t);
    const account = await t.makeAuth().resumeSignIn(redirectUrl);
    expect(account.email).toBe("test.user@gmail.com");
    expect(await t.store.isSignedIn()).toBe(true);
    expect(await t.pendingStore.get()).toBeNull();
  });

  it("does not resume a sign-in that was started more than 15 minutes ago", async () => {
    const t = setup({ platform: "android" });
    const redirectUrl = await startAndDie(t);
    t.clock.t += 16 * 60_000;
    expect(await t.makeAuth().resumeSignIn(redirectUrl)).toBeNull();
    expect(await t.store.isSignedIn()).toBe(false);
  });

  it("does nothing when no sign-in was pending", async () => {
    const t = setup({ platform: "android" });
    expect(await t.auth.resumeSignIn(`${ANDROID_REDIRECT}?code=x&state=y`)).toBeNull();
  });
});

describe("Google tokens", () => {
  it("renews the access token without a new refresh token, over and over (Google does not rotate)", async () => {
    const t = setup();
    await t.auth.signIn(t.browser());
    const first = await t.store.getAccessToken({ forceRefresh: true });
    const second = await t.store.getAccessToken({ forceRefresh: true });
    expect(second).not.toBe(first);
    expect(await t.store.isSignedIn()).toBe(true);
    const refreshes = t.tokenRequests().filter((r) => /grant_type=refresh_token/.test(r.body));
    expect(refreshes).toHaveLength(2);
    const [a, b] = refreshes.map((r) => new URLSearchParams(r.body).get("refresh_token"));
    expect(a).toBe(b); // the same refresh token both times
    expect(new URLSearchParams(refreshes[0].body).get("client_secret")).toBe(
      DEFAULT_CLIENTS.desktop.secret,
    );
  });

  it("asks for a new sign-in when the user withdrew the access", async () => {
    const t = setup();
    await t.auth.signIn(t.browser());
    t.server.revokeGrants();
    await expect(t.store.getAccessToken({ forceRefresh: true })).rejects.toMatchObject({
      code: "reauth_required",
    });
    expect(await t.store.needsReauth()).toBe(true);
    expect(await t.store.isSignedIn()).toBe(false);
  });

  it("asks for a new sign-in after a week while the consent screen is in Testing status", async () => {
    const t = setup();
    await t.auth.signIn(t.browser());
    t.clock.t += 7 * 24 * 3600 * 1000 + 1000;
    await expect(t.store.getAccessToken()).rejects.toMatchObject({ code: "reauth_required" });
  });

  it("keeps the session when a refresh fails for another reason (no network)", async () => {
    const t = setup({
      http: (http) => async (url, init) => {
        if (t.offline && String(url).includes("/token")) throw new Error("offline");
        return http(url, init);
      },
    });
    await t.auth.signIn(t.browser());
    t.offline = true;
    await expect(t.store.getAccessToken({ forceRefresh: true })).rejects.toThrow("offline");
    expect(await t.store.isSignedIn()).toBe(true);
    expect(await t.store.needsReauth()).toBe(false);
  });
});

describe("Google client settings", () => {
  it("knows both clients of the project, asks only for the app data scope plus identity", () => {
    expect(GOOGLE_DEFAULTS.clients.desktop.clientId).toBe(DEFAULT_CLIENTS.desktop.id);
    expect(GOOGLE_DEFAULTS.clients.android.clientId).toBe(DEFAULT_CLIENTS.android.id);
    expect(GOOGLE_DEFAULTS.clients.android.clientSecret).toBe("");
    expect(GOOGLE_DEFAULTS.scope.split(" ").sort()).toEqual(
      [SCOPE_APPDATA, "openid", "email", "profile"].sort(),
    );
  });
});
