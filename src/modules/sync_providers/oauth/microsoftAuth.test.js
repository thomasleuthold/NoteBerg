/**
 * Signing in to Microsoft (OAuth authorization code with PKCE, public client)
 * against the mock identity server. The "browser" is simulated: opening the URL
 * makes the mock server answer what the sign-in page would.
 */
import { fetch } from "@tauri-apps/plugin-http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockGraphServer, wireGraphServer } from "../../__fixtures__/mockGraphServer.js";
import { noOriginFetch } from "../onedrive/http.js";
import { createMicrosoftAuth, MICROSOFT_DEFAULTS } from "./microsoftAuth.js";
import { createChunkedSecrets } from "./secureChunks.js";
import { createTokenStore } from "./tokenStore.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));

const LOOPBACK = "http://localhost:53586";

function memoryPending() {
  let value = null;
  return {
    get: async () => value,
    set: async (v) => {
      value = v;
    },
    clear: async () => {
      value = null;
    },
  };
}

function setup({
  http = noOriginFetch(fetch),
  config,
  redirectUri = LOOPBACK,
  pendingStore = memoryPending(),
  now,
} = {}) {
  const server = new MockGraphServer();
  wireGraphServer(fetch, server);
  const keystore = new Map();
  const secrets = createChunkedSecrets({
    get: async (k) => keystore.get(k) ?? null,
    save: async (k, v) => void keystore.set(k, v),
    remove: async (k) => void keystore.delete(k),
  });
  let auth;
  const store = createTokenStore({
    storageKey: "onedrive",
    secrets,
    refreshTokens: (token) => auth.refreshTokens(token),
  });
  auth = createMicrosoftAuth({ http, store, config, pendingStore, now });

  const order = [];
  let resolveRedirect;
  const redirected = new Promise((resolve) => {
    resolveRedirect = resolve;
  });
  const receiver = {
    redirectUri,
    wait: vi.fn(() => {
      order.push("listening");
      return redirected;
    }),
  };
  const openBrowser = vi.fn(async (url) => {
    order.push("browser");
    const outcome = server.authorize(url);
    if (outcome.error) throw new Error(outcome.error);
    resolveRedirect(outcome.redirectUrl);
  });
  return {
    server,
    store,
    auth,
    receiver,
    openBrowser,
    order,
    resolveRedirect,
    keystore,
    pendingStore,
  };
}

beforeEach(() => vi.clearAllMocks());

describe("the authorization request", () => {
  it("asks for the app folder, offline access and the profile, with PKCE S256 and a state", () => {
    const { auth } = setup();
    const url = new URL(
      auth.buildAuthorizeUrl({ redirectUri: LOOPBACK, challenge: "CHAL", state: "ST" }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize",
    );
    const p = url.searchParams;
    expect(p.get("client_id")).toBe(MICROSOFT_DEFAULTS.clientId);
    expect(p.get("response_type")).toBe("code");
    expect(p.get("redirect_uri")).toBe(LOOPBACK);
    expect(p.get("scope")).toBe("Files.ReadWrite.AppFolder offline_access User.Read");
    expect(p.get("code_challenge")).toBe("CHAL");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("state")).toBe("ST");
    expect(p.get("prompt")).toBe("select_account");
  });

  it("uses another app registration and tenant when they are configured (bring your own)", () => {
    const { auth } = setup({ config: { clientId: "my-client-id", authority: "contoso-tenant" } });
    const url = new URL(
      auth.buildAuthorizeUrl({ redirectUri: LOOPBACK, challenge: "c", state: "s" }),
    );
    expect(url.pathname).toBe("/contoso-tenant/oauth2/v2.0/authorize");
    expect(url.searchParams.get("client_id")).toBe("my-client-id");
  });
});

describe("signing in", () => {
  it("ends signed in, with the account from Microsoft Graph", async () => {
    const { auth, store, receiver, openBrowser } = setup();
    const account = await auth.signIn({ receiver, openBrowser });
    expect(account).toEqual({
      id: "acct-1",
      name: "Test User",
      email: "test.user@example.com",
    });
    expect(await store.isSignedIn()).toBe(true);
    expect((await store.getAccount()).email).toBe("test.user@example.com");
    expect(await store.getAccessToken()).toMatch(/^access-/);
  });

  it("starts listening for the redirect before it opens the browser", async () => {
    const { auth, receiver, openBrowser, order } = setup();
    await auth.signIn({ receiver, openBrowser });
    expect(order).toEqual(["listening", "browser"]);
    const sentState = new URL(openBrowser.mock.calls[0][0]).searchParams.get("state");
    expect(receiver.wait).toHaveBeenCalledWith(sentState);
  });

  it("works with the custom-scheme redirect the Android app uses", async () => {
    const redirectUri = "eu.noteberg.app://oauth/microsoft";
    const { auth, receiver, openBrowser, store } = setup({ redirectUri });
    await auth.signIn({ receiver, openBrowser });
    expect(await store.isSignedIn()).toBe(true);
  });

  it("is cancelled, and stays signed out, when the user declines", async () => {
    const { auth, server, receiver, openBrowser, store } = setup();
    server.declineNextConsent();
    await expect(auth.signIn({ receiver, openBrowser })).rejects.toMatchObject({
      code: "cancelled",
    });
    expect(await store.isSignedIn()).toBe(false);
  });

  it("refuses a redirect whose state is not the one it sent, and exchanges nothing", async () => {
    const { auth, server, receiver, openBrowser, store } = setup();
    openBrowser.mockImplementation(async (url) => {
      const { redirectUrl } = server.authorize(url);
      const tampered = new URL(redirectUrl);
      tampered.searchParams.set("state", "somebody-elses");
      receiver.resolve(tampered.toString());
    });
    let resolve;
    receiver.wait.mockImplementation(() => new Promise((r) => (resolve = r)));
    receiver.resolve = (u) => resolve(u);
    await expect(auth.signIn({ receiver, openBrowser })).rejects.toMatchObject({
      code: "state_mismatch",
    });
    expect(server.requests.some((r) => r.path.endsWith("/token"))).toBe(false);
    expect(await store.isSignedIn()).toBe(false);
  });

  it("reports why Microsoft refused the code, and stays signed out", async () => {
    const { auth, server, receiver, openBrowser, store } = setup();
    let resolve;
    receiver.wait.mockImplementation(() => new Promise((r) => (resolve = r)));
    openBrowser.mockImplementation(async (url) => {
      const { redirectUrl } = server.authorize(url);
      const spoiled = new URL(redirectUrl);
      spoiled.searchParams.set("code", "not-a-code");
      resolve(spoiled.toString());
    });
    await expect(auth.signIn({ receiver, openBrowser })).rejects.toMatchObject({
      code: "invalid_grant",
    });
    expect(await store.isSignedIn()).toBe(false);
  });

  it("stays signed out when the network fails during the exchange", async () => {
    const { auth, server, receiver, openBrowser, store } = setup();
    // The token endpoint is the first request after the browser
    fetch.mockImplementationOnce(async () => {
      throw new Error("Network error");
    });
    const original = fetch.getMockImplementation();
    fetch.mockImplementation(async (...args) => original(...args));
    await expect(auth.signIn({ receiver, openBrowser })).rejects.toThrow(/network/i);
    expect(await store.isSignedIn()).toBe(false);
    expect(server.requests.length).toBe(0);
  });

  it("fails clearly when the answer has no refresh token (offline_access was not granted)", async () => {
    const { auth, server, receiver, openBrowser, store } = setup();
    const issue = server._issue.bind(server);
    server._issue = () => {
      const { refresh_token: _dropped, ...rest } = issue();
      return rest;
    };
    await expect(auth.signIn({ receiver, openBrowser })).rejects.toMatchObject({
      code: "no_refresh_token",
    });
    expect(await store.isSignedIn()).toBe(false);
  });

  it("passes on a timeout or cancel from the receiver", async () => {
    const { auth, receiver, openBrowser, store } = setup();
    receiver.wait.mockImplementation(() => {
      const error = new Error("Sign-in timed out");
      error.code = "timeout";
      return Promise.reject(error);
    });
    await expect(auth.signIn({ receiver, openBrowser })).rejects.toMatchObject({ code: "timeout" });
    expect(await store.isSignedIn()).toBe(false);
  });
});

describe("the Origin header (found on Android)", () => {
  it("is refused by Microsoft when the HTTP plugin's default is left alone", async () => {
    // The plugin adds the webview's origin unless told not to
    const { auth, receiver, openBrowser } = setup({ http: fetch });
    await expect(auth.signIn({ receiver, openBrowser })).rejects.toThrow(/AADSTS90023/);
  });

  it("is not sent by the client the provider uses", async () => {
    const { auth, server, receiver, openBrowser } = setup();
    await auth.signIn({ receiver, openBrowser });
    const wire = server.requests.filter((r) => r.host === "login.microsoftonline.com");
    expect(wire.length).toBeGreaterThan(0);
    expect(wire.every((r) => r.headers.origin === undefined)).toBe(true);
  });
});

describe("refreshing", () => {
  it("returns new tokens, and the refresh token changes", async () => {
    const { auth, server } = setup();
    const first = server.issueTokens();
    const next = await auth.refreshTokens(first.refresh_token);
    expect(next.access_token).toBeTruthy();
    expect(next.refresh_token).not.toBe(first.refresh_token);
  });

  it("rejects with code invalid_grant when the refresh token is no good (the store then asks for a new sign-in)", async () => {
    const { auth } = setup();
    await expect(auth.refreshTokens("not-a-token")).rejects.toMatchObject({
      code: "invalid_grant",
    });
  });
});

describe("resuming a sign-in after the app was closed (Android may kill it while the browser is open)", () => {
  /** Start a sign-in whose redirect never reaches this process; returns what the browser would be sent to. */
  async function abandonedSignIn(ctx) {
    let browserUrl;
    const receiver = { redirectUri: LOOPBACK, wait: () => new Promise(() => {}) };
    const openBrowser = vi.fn(async (url) => {
      browserUrl = url;
    });
    ctx.auth.signIn({ receiver, openBrowser }).catch(() => {});
    await vi.waitFor(() => expect(browserUrl).toBeDefined());
    return ctx.server.authorize(browserUrl).redirectUrl;
  }

  it("keeps what it needs to finish the sign-in before it opens the browser", async () => {
    const ctx = setup();
    await abandonedSignIn(ctx);
    const pending = await ctx.pendingStore.get();
    expect(pending.verifier).toBeTruthy();
    expect(pending.state).toBeTruthy();
    expect(pending.redirectUri).toBe(LOOPBACK);
  });

  it("finishes the sign-in when the redirect arrives in a new process", async () => {
    const first = setup();
    const redirectUrl = await abandonedSignIn(first);
    // A new process: new auth and token store, the same stored pending sign-in and keystore
    const second = setup({ pendingStore: first.pendingStore });
    second.server.nodes = first.server.nodes;
    second.server._codes = first.server._codes;
    second.server._refreshTokens = first.server._refreshTokens;
    second.server._accessTokens = first.server._accessTokens;
    const account = await second.auth.resumeSignIn(redirectUrl);
    expect(account.email).toBe("test.user@example.com");
    expect(await second.store.isSignedIn()).toBe(true);
    expect(await second.pendingStore.get()).toBeNull();
  });

  it("does nothing for a redirect when no sign-in was started", async () => {
    const { auth, server, store } = setup();
    expect(await auth.resumeSignIn(`${LOOPBACK}/?code=abc&state=xyz`)).toBeNull();
    expect(server.requests.length).toBe(0);
    expect(await store.isSignedIn()).toBe(false);
  });

  it("forgets a sign-in that was started long ago", async () => {
    const clock = { t: 1_000_000 };
    const ctx = setup({ now: () => clock.t });
    const redirectUrl = await abandonedSignIn(ctx);
    clock.t += 16 * 60_000;
    expect(await ctx.auth.resumeSignIn(redirectUrl)).toBeNull();
    expect(await ctx.pendingStore.get()).toBeNull();
    expect(await ctx.store.isSignedIn()).toBe(false);
  });

  it("refuses a redirect whose state is not the pending one, and forgets the pending sign-in", async () => {
    const ctx = setup();
    const redirectUrl = await abandonedSignIn(ctx);
    const forged = new URL(redirectUrl);
    forged.searchParams.set("state", "forged");
    await expect(ctx.auth.resumeSignIn(forged.toString())).rejects.toMatchObject({
      code: "state_mismatch",
    });
    expect(await ctx.pendingStore.get()).toBeNull();
    expect(await ctx.store.isSignedIn()).toBe(false);
  });

  it("clears the pending sign-in when the sign-in ends, whether it worked or not", async () => {
    const ok = setup();
    await ok.auth.signIn({ receiver: ok.receiver, openBrowser: ok.openBrowser });
    expect(await ok.pendingStore.get()).toBeNull();

    const declined = setup();
    declined.server.declineNextConsent();
    await declined.auth
      .signIn({ receiver: declined.receiver, openBrowser: declined.openBrowser })
      .catch(() => {});
    expect(await declined.pendingStore.get()).toBeNull();
  });
});
