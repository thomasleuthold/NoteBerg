/**
 * The Google Drive account as the settings screen sees it: signing in and out, the
 * passphrase that protects the folder, a connection test. Everything below the service
 * (the provider, the token store, the sign-in protocol, the shared cloud service) has its
 * own tests; these check that the pieces are put together correctly for Google, with the
 * Drive mock standing in for Google.
 */
import { fetch } from "@tauri-apps/plugin-http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CLIENTS,
  MockDriveServer,
  wireDriveServer,
} from "../../__fixtures__/mockDriveServer.js";
import { createMemoryKeystore } from "../__contract__/memoryKeystore.js";
import { GOOGLE_ANDROID_REDIRECT_URI } from "../oauth/googleClients.js";
import { createGoogleDriveService, resumeSignInOnStart } from "./googleDriveService.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const LOOPBACK = "http://localhost:53586";

/** A browser that does what Google's page does, as soon as it is opened. */
function simulatedBrowser(server, { redirectUri = LOOPBACK } = {}) {
  let resolveWait;
  let rejectWait;
  const redirected = new Promise((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  return {
    createReceiver: async () => ({
      redirectUri,
      wait: () => redirected,
      cancel: async () => {
        const error = new Error("The sign-in was cancelled");
        error.code = "cancelled";
        rejectWait(error);
      },
    }),
    openBrowser: vi.fn(async (url) => {
      const outcome = server.authorize(url);
      if (outcome.redirectUrl) resolveWait(outcome.redirectUrl);
      else rejectWait(new Error(outcome.error));
    }),
  };
}

function setup({
  server = new MockDriveServer(),
  keystore = createMemoryKeystore(),
  storage,
  browser,
  platform = "desktop",
  client = {
    clientId: DEFAULT_CLIENTS.desktop.id,
    clientSecret: DEFAULT_CLIENTS.desktop.secret,
  },
} = {}) {
  vi.clearAllMocks();
  wireDriveServer(fetch, server);
  const b = browser ?? simulatedBrowser(server);
  const localStore = storage ?? new Map();
  const service = createGoogleDriveService({
    fetchImpl: fetch,
    keystore,
    storage: {
      getItem: (k) => localStore.get(k) ?? null,
      setItem: (k, v) => void localStore.set(k, v),
      removeItem: (k) => void localStore.delete(k),
    },
    createReceiver: b.createReceiver,
    openBrowser: b.openBrowser,
    platform,
    client: platform === "desktop" ? client : null,
    iterations: 1000,
    retryDelayMs: 0,
  });
  return { service, server, keystore, localStore, browser: b };
}

async function expectCode(promise, code) {
  let error = null;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error?.code).toBe(code);
}

beforeEach(() => vi.clearAllMocks());

describe("signing in", () => {
  it("starts signed out", async () => {
    const { service } = setup();
    expect(await service.status()).toEqual({
      signedIn: false,
      needsReauth: false,
      account: null,
      hasKey: false,
      plain: false,
    });
  });

  it("is the provider of Google Drive, with no sharing and no live sync", async () => {
    const { service } = setup();
    expect(service.provider.id).toBe("googledrive");
    expect(service.provider.capabilities).toMatchObject({ sharing: false, liveSync: false });
  });

  it("signs in through the browser and then knows the account", async () => {
    const { service } = setup();
    const account = await service.signIn();
    expect(account.email).toBe("test.user@gmail.com");
    expect(await service.status()).toMatchObject({
      signedIn: true,
      needsReauth: false,
      hasKey: false,
      account: { name: "Test User", email: "test.user@gmail.com" },
    });
  });

  it("can be cancelled while it waits for the browser", async () => {
    const server = new MockDriveServer();
    const browser = simulatedBrowser(server);
    browser.openBrowser.mockImplementation(async () => {}); // the user does nothing
    const { service } = setup({ server, browser });
    const signingIn = service.signIn();
    await vi.waitFor(() => expect(browser.openBrowser).toHaveBeenCalled());
    await service.cancelSignIn();
    await expectCode(signingIn, "cancelled");
    expect((await service.status()).signedIn).toBe(false);
  });

  it("is refused, with a code the screen can explain, when the Drive permission was left unticked", async () => {
    const server = new MockDriveServer();
    server.grantOnly(["openid", "email", "profile"]);
    const { service } = setup({ server });
    await expectCode(service.signIn(), "scope_missing");
    expect((await service.status()).signedIn).toBe(false);
  });

  it("is refused, with a code the screen can explain, in a build that has no client secret", async () => {
    const { service } = setup({
      client: { clientId: DEFAULT_CLIENTS.desktop.id, clientSecret: "" },
    });
    await expectCode(service.signIn(), "not_configured");
  });

  it("tells the engine the folder is encrypted once it was set up that way", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    expect(service.provider.encrypted).toBe(true);
  });

  it("signs out: the account, the tokens and the key are gone from this device", async () => {
    const { service, keystore, localStore } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    await service.signOut();
    expect(await service.status()).toMatchObject({ signedIn: false, hasKey: false, account: null });
    expect(keystore.map.size).toBe(0);
    expect([...localStore.keys()]).toEqual([]);
  });

  it("says a new sign-in is needed when the user withdrew the access", async () => {
    const server = new MockDriveServer();
    const { service } = setup({ server });
    await service.signIn();
    await service.setUpEncryption("pw");
    server.revokeGrants(); // Google no longer accepts the refresh token
    await expect(service.provider.list("/NoteBerg")).rejects.toMatchObject({
      code: "reauth_required",
    });
    expect(await service.status()).toMatchObject({ signedIn: false, needsReauth: true });
    expect((await service.status()).account.email).toBe("test.user@gmail.com");
  });

  it("says a new sign-in is needed a week later while the consent screen is in Testing status", async () => {
    const clock = { t: Date.UTC(2026, 10, 26) };
    const server = new MockDriveServer({ now: () => clock.t });
    const { service } = setup({ server });
    // the service reads the real clock for token expiry; the server's clock is what ages the token
    await service.signIn();
    await service.setUpEncryption("pw");
    clock.t += 8 * 24 * 3600 * 1000;
    server.revokeAccessTokens();
    await expect(service.provider.list("/NoteBerg")).rejects.toMatchObject({
      code: "reauth_required",
    });
  });
});

describe("the passphrase", () => {
  it("is to be chosen on the first device, which finds an empty folder", async () => {
    const { service } = setup();
    await service.signIn();
    expect(await service.encryptionState()).toEqual({ mode: "choose" });
  });

  it("makes the provider usable, and what is stored is ciphertext", async () => {
    const { service, server } = setup();
    await service.signIn();
    expect(await service.provider.isAuthenticated()).toBe(false); // no key yet
    await service.setUpEncryption("my passphrase");
    expect(await service.provider.isAuthenticated()).toBe(true);
    expect(await service.encryptionState()).toEqual({ mode: "ready" });

    await service.provider.mkdir("/NoteBerg/notebooks");
    await service.provider.write("/NoteBerg/notebooks/_tombstones.json", '{"secret":"diary"}');
    const stored = new TextDecoder("latin1").decode(
      server.bytesOf("/NoteBerg/notebooks/_tombstones.json"),
    );
    expect(stored).not.toContain("diary");
  });

  it("is asked for on the second device, and a wrong one is refused", async () => {
    const server = new MockDriveServer();
    const first = setup({ server });
    await first.service.signIn();
    await first.service.setUpEncryption("shared passphrase");
    await first.service.provider.mkdir("/NoteBerg/notebooks");
    await first.service.provider.write("/NoteBerg/notebooks/_tombstones.json", "from device one");

    const second = setup({ server });
    await second.service.signIn();
    expect(await second.service.encryptionState()).toEqual({ mode: "join" });
    await expectCode(second.service.joinEncryption("not it"), "wrong_passphrase");
    expect((await second.service.status()).hasKey).toBe(false);
    await second.service.joinEncryption("shared passphrase");
    expect(
      (await second.service.provider.read("/NoteBerg/notebooks/_tombstones.json")).content,
    ).toBe("from device one");
  });

  it("blocks a folder that holds data written without a passphrase", async () => {
    const server = new MockDriveServer();
    server.seedNotebook("old", { title: "From before" });
    const { service } = setup({ server });
    await service.signIn();
    expect(await service.encryptionState()).toEqual({ mode: "blocked" });
    await expectCode(service.setUpEncryption("pw"), "folder_not_empty");
  });

  it("cannot be looked at when Google cannot be reached, and says so instead of guessing", async () => {
    const { service } = setup();
    await service.signIn();
    fetch.mockImplementation(async () => {
      throw new Error("Network error");
    });
    expect(await service.encryptionState()).toMatchObject({ mode: "unknown" });
  });
});

describe("a folder without encryption", () => {
  it("is chosen on the first device, and then syncs files as they are", async () => {
    const { service, server } = setup();
    await service.signIn();
    expect(await service.provider.isAuthenticated()).toBe(false); // nothing chosen yet
    await service.setUpPlain();
    expect(await service.provider.isAuthenticated()).toBe(true);
    expect(service.provider.encrypted).toBe(false);
    expect(await service.encryptionState()).toEqual({ mode: "ready" });
    expect(await service.status()).toMatchObject({ hasKey: false, plain: true });

    await service.provider.mkdir("/NoteBerg/notebooks");
    await service.provider.write("/NoteBerg/notebooks/_tombstones.json", '{"secret":"diary"}');
    const stored = new TextDecoder("latin1").decode(
      server.bytesOf("/NoteBerg/notebooks/_tombstones.json"),
    );
    expect(stored).toContain("diary");
  });

  it("is followed by the second device without a passphrase, and the folder's marker stays out of sight", async () => {
    const server = new MockDriveServer();
    const first = setup({ server });
    await first.service.signIn();
    await first.service.setUpPlain();
    await first.service.provider.mkdir("/NoteBerg/notebooks");
    await first.service.provider.write("/NoteBerg/notebooks/_tombstones.json", "from device one");

    const second = setup({ server });
    await second.service.signIn();
    expect(await second.service.encryptionState()).toEqual({ mode: "joinPlain" });
    await second.service.joinPlain();
    expect(
      (await second.service.provider.read("/NoteBerg/notebooks/_tombstones.json")).content,
    ).toBe("from device one");
    const everything = await second.service.provider.listTree("/NoteBerg");
    expect(everything.map((i) => i.name)).not.toContain("_plain.json");
  });

  it("cannot be followed when the folder is encrypted", async () => {
    const server = new MockDriveServer();
    const first = setup({ server });
    await first.service.signIn();
    await first.service.setUpEncryption("pw");
    const second = setup({ server });
    await second.service.signIn();
    await expectCode(second.service.joinPlain(), "not_plain");
    expect((await second.service.status()).plain).toBe(false);
  });

  it("is remembered across a restart, and forgotten on sign-out", async () => {
    const first = setup();
    await first.service.signIn();
    await first.service.setUpPlain();
    const restarted = setup({
      server: first.server,
      keystore: first.keystore,
      storage: first.localStore,
    });
    expect(await restarted.service.encryptionState()).toEqual({ mode: "ready" });
    await restarted.service.signOut();
    expect(await restarted.service.status()).toMatchObject({ plain: false, signedIn: false });
  });
});

describe("the connection test", () => {
  it("passes every step when all is well", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    const result = await service.testConnection();
    expect(result.success).toBe(true);
    expect(result.steps.map((s) => [s.id, s.ok])).toEqual([
      ["signin", true],
      ["reach", true],
      ["folder", true],
      ["encryption", true],
    ]);
    expect(result.account.email).toBe("test.user@gmail.com");
  });

  it("names Google Drive, not another service, when nobody is signed in", async () => {
    const { service } = setup();
    const result = await service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ id: "signin", ok: false });
    expect(result.error).toContain("Google Drive");
  });

  it("fails at the reach step, not the sign-in step, when Google cannot be reached", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    fetch.mockImplementation(async () => {
      throw new Error("Network error");
    });
    const result = await service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps.map((s) => [s.id, s.ok])).toEqual([
      ["signin", true],
      ["reach", false],
    ]);
  });

  it("fails at the sign-in step when the user withdrew the access", async () => {
    const server = new MockDriveServer();
    const { service } = setup({ server });
    await service.signIn();
    await service.setUpEncryption("pw");
    server.revokeGrants();
    const result = await service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.id === "signin")).toMatchObject({ ok: false });
  });

  it("fails at the encryption step when this device's passphrase is not the folder's", async () => {
    const server = new MockDriveServer();
    const first = setup({ server });
    await first.service.signIn();
    await first.service.setUpEncryption("one");
    const second = setup({ server });
    await second.service.signIn();
    await second.service.joinEncryption("one"); // the right passphrase...
    await first.service.provider.remove("/NoteBerg/_keycheck.json"); // ...but the folder lost its check
    const result = await second.service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.id === "encryption")).toMatchObject({ ok: false });
    expect(result.steps.find((s) => s.id === "folder")).toMatchObject({ ok: true });
  });
});

describe("on Android", () => {
  const android = () => {
    const server = new MockDriveServer();
    const browser = simulatedBrowser(server, { redirectUri: GOOGLE_ANDROID_REDIRECT_URI });
    return { server, browser };
  };

  it("signs in with the Android client and its own redirect address, without a client secret", async () => {
    const { server, browser } = android();
    const { service } = setup({ server, browser, platform: "android" });
    const account = await service.signIn();
    expect(account.email).toBe("test.user@gmail.com");
    const opened = new URL(browser.openBrowser.mock.calls[0][0]);
    expect(opened.searchParams.get("client_id")).toBe(DEFAULT_CLIENTS.android.id);
    expect(opened.searchParams.get("redirect_uri")).toBe(GOOGLE_ANDROID_REDIRECT_URI);
    const tokenCalls = server.requests.filter((r) => r.host === "oauth2.googleapis.com");
    expect(new URLSearchParams(tokenCalls[0].body).has("client_secret")).toBe(false);
  });

  it("uploads in smaller chunks (the HTTP plugin's IPC costs about twelve times the body)", async () => {
    const { server, browser } = android();
    const { service } = setup({ server, browser, platform: "android" });
    await service.signIn();
    await service.setUpPlain();
    await service.provider.mkdir("/NoteBerg/notebooks");
    const bytes = Uint8Array.from({ length: 2_500_000 }, (_, i) => i % 251);
    await service.provider.write("/NoteBerg/notebooks/big.bin", new Blob([bytes]));
    const chunks = server.requests.filter((r) => r.method === "PUT");
    expect(chunks.length).toBe(3); // 1 MiB, 1 MiB, the rest
    expect(chunks[0].headers["content-range"]).toBe("bytes 0-1048575/2500000");
  });

  it("finishes a sign-in that the redirect interrupted, when the app starts again", async () => {
    const { server, browser } = android();
    const first = setup({ server, browser, platform: "android" });
    // The app is killed while the browser is open: the sign-in stays pending in storage
    browser.openBrowser.mockImplementation(async (url) => {
      first.redirectUrl = server.authorize(url).redirectUrl;
    });
    const signingIn = first.service.signIn();
    signingIn.catch(() => {});
    await vi.waitFor(() => expect(first.redirectUrl).toBeTruthy());

    const restarted = setup({
      server,
      keystore: first.keystore,
      storage: first.localStore,
      platform: "android",
    });
    const account = await resumeSignInOnStart({
      onAndroid: true,
      getLinks: async () => [first.redirectUrl],
      service: () => restarted.service,
    });
    expect(account.email).toBe("test.user@gmail.com");
    expect((await restarted.service.status()).signedIn).toBe(true);
  });

  it("ignores a link that is not Google's, and does nothing off Android", async () => {
    const resumeSignIn = vi.fn(async () => ({ email: "x" }));
    const service = () => ({ resumeSignIn });
    expect(
      await resumeSignInOnStart({
        onAndroid: true,
        getLinks: async () => ["eu.noteberg.app://oauth/microsoft?code=x"],
        service,
      }),
    ).toBeNull();
    expect(
      await resumeSignInOnStart({
        onAndroid: false,
        getLinks: async () => [`${GOOGLE_ANDROID_REDIRECT_URI}?code=x`],
        service,
      }),
    ).toBeNull();
    expect(resumeSignIn).not.toHaveBeenCalled(); // an error would be swallowed, so look at the call itself

    const link = `${GOOGLE_ANDROID_REDIRECT_URI}?code=x&state=y`;
    await resumeSignInOnStart({
      onAndroid: true,
      getLinks: async () => ["other://x", link],
      service,
    });
    expect(resumeSignIn).toHaveBeenCalledWith(link);
  });
});
