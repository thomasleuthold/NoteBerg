/**
 * The OneDrive account as the settings screen sees it: signing in and out, the
 * passphrase that protects the folder, a connection test, and the app
 * registration the sign-in uses. Everything below the service (the provider, the
 * token store, the sign-in protocol) has its own tests; these check that the
 * pieces are put together correctly.
 */
import { fetch } from "@tauri-apps/plugin-http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MockGraphServer, wireGraphServer } from "../../__fixtures__/mockGraphServer.js";
import { createMemoryKeystore } from "../__contract__/memoryKeystore.js";
import { createKeyCheck } from "../crypto/syncCrypto.js";
import { createOneDriveService, resumeSignInOnStart } from "./onedriveService.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

const LOOPBACK = "http://localhost:53586";

/** A browser that does what the Microsoft page does, as soon as it is opened. */
function simulatedBrowser(server) {
  let resolveWait;
  let rejectWait;
  const redirected = new Promise((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  return {
    createReceiver: async () => ({
      redirectUri: LOOPBACK,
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
    }),
  };
}

function setup({
  server = new MockGraphServer(),
  keystore = createMemoryKeystore(),
  storage,
  browser,
  platform,
} = {}) {
  vi.clearAllMocks();
  wireGraphServer(fetch, server);
  const b = browser ?? simulatedBrowser(server);
  const localStore = storage ?? new Map();
  const service = createOneDriveService({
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

  it("signs in through the browser and then knows the account", async () => {
    const { service } = setup();
    const account = await service.signIn();
    expect(account.email).toBe("test.user@example.com");
    expect(await service.status()).toMatchObject({
      signedIn: true,
      needsReauth: false,
      hasKey: false,
      account: { name: "Test User", email: "test.user@example.com" },
    });
  });

  it("can be cancelled while it waits for the browser", async () => {
    const server = new MockGraphServer();
    const browser = simulatedBrowser(server);
    browser.openBrowser.mockImplementation(async () => {}); // the user does nothing
    const { service } = setup({ server, browser });
    const signingIn = service.signIn();
    await vi.waitFor(() => expect(browser.openBrowser).toHaveBeenCalled());
    await service.cancelSignIn();
    await expectCode(signingIn, "cancelled");
    expect((await service.status()).signedIn).toBe(false);
  });

  it("tells the engine the folder is encrypted once it was set up that way", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    expect(service.provider.encrypted).toBe(true);
  });

  it("signs out: the account, the tokens and the key are gone from this device", async () => {
    const { service, keystore } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    await service.signOut();
    expect(await service.status()).toMatchObject({ signedIn: false, hasKey: false, account: null });
    expect(keystore.map.size).toBe(0);
  });

  it("says a new sign-in is needed when the sign-in has expired", async () => {
    const server = new MockGraphServer();
    const { service } = setup({ server });
    await service.signIn();
    await service.setUpEncryption("pw");
    server._refreshTokens.clear(); // Microsoft no longer accepts the refresh token
    server.revokeAccessTokens();
    await expect(service.provider.list("/NoteBerg")).rejects.toMatchObject({
      code: "reauth_required",
    });
    expect(await service.status()).toMatchObject({ signedIn: false, needsReauth: true });
    expect((await service.status()).account.email).toBe("test.user@example.com");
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
    const server = new MockGraphServer();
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
    const server = new MockGraphServer();
    server.seedNotebook("old", { title: "From before" });
    const { service } = setup({ server });
    await service.signIn();
    expect(await service.encryptionState()).toEqual({ mode: "blocked" });
    await expectCode(service.setUpEncryption("pw"), "folder_not_empty");
  });

  it("cannot be looked at when OneDrive cannot be reached, and says so instead of guessing", async () => {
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
    expect(service.provider.encrypted).toBe(false); // the engine is told what the folder is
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
    const server = new MockGraphServer();
    const first = setup({ server });
    await first.service.signIn();
    await first.service.setUpPlain();
    await first.service.provider.mkdir("/NoteBerg/notebooks");
    await first.service.provider.write("/NoteBerg/notebooks/_tombstones.json", "from device one");

    const second = setup({ server });
    await second.service.signIn();
    expect(await second.service.provider.isAuthenticated()).toBe(false);
    expect(await second.service.encryptionState()).toEqual({ mode: "joinPlain" });
    await second.service.joinPlain();
    expect(
      (await second.service.provider.read("/NoteBerg/notebooks/_tombstones.json")).content,
    ).toBe("from device one");
    const everything = await second.service.provider.listTree("/NoteBerg");
    expect(everything.map((i) => i.name)).not.toContain("_plain.json");
    expect((await second.service.provider.list("/NoteBerg")).map((i) => i.name)).not.toContain(
      "_plain.json",
    );
  });

  it("cannot be followed when the folder is encrypted", async () => {
    const server = new MockGraphServer();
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

  it("passes the connection test, and fails it once the folder has become encrypted", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpPlain();
    expect((await service.testConnection()).success).toBe(true);

    await service.provider.remove("/NoteBerg/_plain.json"); // hidden from listings, but removable
    const result = await service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.id === "encryption")).toMatchObject({ ok: false });
  });
});

describe("checking the folder before each sync (verifyFolder)", () => {
  it("lets the sync go on while the folder is the one this device set up", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    await expect(service.provider.verifyFolder()).resolves.toBeUndefined();
    expect((await service.status()).hasKey).toBe(true);
  });

  it("stops the sync and forgets the key when the folder was deleted (reset) on OneDrive", async () => {
    const { service, server } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    await service.provider.mkdir("/NoteBerg/notebooks");
    // The user deleted the app folder's contents, key check included
    server.files.delete("/NoteBerg/notebooks");
    server.files.delete("/NoteBerg/_keycheck.json");
    expect(server.has("/NoteBerg/_keycheck.json")).toBe(false);

    await expectCode(service.provider.verifyFolder(), "folder_changed");

    // Signed in still, but sync waits until the folder has been set up again
    expect(await service.status()).toMatchObject({ signedIn: true, hasKey: false, plain: false });
    expect(await service.provider.isAuthenticated()).toBe(false);
    expect(await service.encryptionState()).toEqual({ mode: "choose" });
  });

  it("stops the sync when another device set the folder up with another passphrase", async () => {
    const server = new MockGraphServer();
    const { service } = setup({ server });
    await service.signIn();
    await service.setUpEncryption("one");
    const { keycheck } = await createKeyCheck("different", { iterations: 1000 });
    server.seed("/NoteBerg/_keycheck.json", JSON.stringify(keycheck));

    await expectCode(service.provider.verifyFolder(), "folder_changed");
    expect(await service.encryptionState()).toEqual({ mode: "join" });
  });

  it("stops the sync of an unencrypted folder whose marker is gone, and forgets the choice", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpPlain();
    await service.provider.remove("/NoteBerg/_plain.json");

    await expectCode(service.provider.verifyFolder(), "folder_changed");
    expect(await service.status()).toMatchObject({ signedIn: true, plain: false });
    expect(await service.encryptionState()).toEqual({ mode: "choose" });
  });

  it("forgets nothing when OneDrive cannot be reached: that is no verdict about the folder", async () => {
    const { service } = setup();
    await service.signIn();
    await service.setUpEncryption("pw");
    fetch.mockImplementation(async () => {
      throw new Error("Network error");
    });
    await expect(service.provider.verifyFolder()).rejects.toThrow(/network/i);
    expect((await service.status()).hasKey).toBe(true);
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
    expect(result.account.email).toBe("test.user@example.com");
  });

  it("fails at the sign-in step when nobody is signed in", async () => {
    const { service } = setup();
    const result = await service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps[0]).toMatchObject({ id: "signin", ok: false });
    expect(result.steps.length).toBe(1);
    expect(result.error).toMatch(/sign/i);
  });

  it("fails at the reach step, not the sign-in step, when OneDrive cannot be reached", async () => {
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
    expect(result.error).toMatch(/network/i);
  });

  it("fails at the encryption step when the key of this device is not the folder's", async () => {
    const server = new MockGraphServer();
    const { service } = setup({ server });
    await service.signIn();
    await service.setUpEncryption("one");
    // The folder's key check is replaced by one made from another passphrase (the folder was reset elsewhere)
    const { keycheck } = await createKeyCheck("different", { iterations: 1000 });
    server.seed("/NoteBerg/_keycheck.json", JSON.stringify(keycheck));
    const result = await service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps.find((s) => s.id === "encryption")).toMatchObject({ ok: false });
    expect(result.error).toMatch(/not the folder's/i);
  });

  it("reports a sign-in that has expired as such", async () => {
    const server = new MockGraphServer();
    const { service } = setup({ server });
    await service.signIn();
    await service.setUpEncryption("pw");
    server._refreshTokens.clear();
    server.revokeAccessTokens();
    const result = await service.testConnection();
    expect(result.success).toBe(false);
    expect(result.steps[0]).toMatchObject({ id: "signin", ok: false });
    expect(result.error).toMatch(/sign in again/i);
  });
});

describe("the app registration (bring your own)", () => {
  it("is Nextcloud's own default until another one is saved", async () => {
    const { service } = setup();
    expect(service.getConfig()).toEqual({ clientId: "", authority: "" });
  });

  it("is saved, and the sign-in then uses it", async () => {
    const server = new MockGraphServer({ clientId: "11111111-2222-3333-4444-555555555555" });
    const { service, browser } = setup({ server });
    await service.saveConfig({
      clientId: "11111111-2222-3333-4444-555555555555",
      authority: "contoso.onmicrosoft.com",
    });
    await service.signIn();
    const url = new URL(browser.openBrowser.mock.calls[0][0]);
    expect(url.pathname).toBe("/contoso.onmicrosoft.com/oauth2/v2.0/authorize");
    expect(url.searchParams.get("client_id")).toBe("11111111-2222-3333-4444-555555555555");
  });

  it("is remembered across a restart", async () => {
    const first = setup();
    await first.service.saveConfig({
      clientId: "11111111-2222-3333-4444-555555555555",
      authority: "organizations",
    });
    const second = setup({ storage: first.localStore });
    expect(second.service.getConfig()).toEqual({
      clientId: "11111111-2222-3333-4444-555555555555",
      authority: "organizations",
    });
  });

  it("refuses a client ID that is not one, and an authority with odd characters", async () => {
    const { service } = setup();
    await expect(service.saveConfig({ clientId: "not-a-guid", authority: "" })).rejects.toThrow(
      /client id/i,
    );
    await expect(service.saveConfig({ clientId: "", authority: "a/b?c" })).rejects.toThrow(
      /tenant/i,
    );
    expect(service.getConfig()).toEqual({ clientId: "", authority: "" });
  });

  it("can be cleared to go back to the default", async () => {
    const { service } = setup();
    await service.saveConfig({
      clientId: "11111111-2222-3333-4444-555555555555",
      authority: "organizations",
    });
    await service.saveConfig({ clientId: "", authority: "" });
    expect(service.getConfig()).toEqual({ clientId: "", authority: "" });
  });

  it("cannot be changed while signed in (the app folder would no longer be the same)", async () => {
    const { service } = setup();
    await service.signIn();
    await expect(
      service.saveConfig({ clientId: "11111111-2222-3333-4444-555555555555", authority: "" }),
    ).rejects.toThrow(/sign out/i);
  });
});

describe("finishing a sign-in after the app was closed (Android)", () => {
  it("completes the pending sign-in from the link that started the app", async () => {
    const server = new MockGraphServer();
    const browser = simulatedBrowser(server);
    let sent;
    browser.openBrowser.mockImplementation(async (url) => {
      sent = server.authorize(url).redirectUrl; // the redirect never reaches this process
    });
    const first = setup({ server, browser });
    first.service.signIn().catch(() => {});
    await vi.waitFor(() => expect(sent).toBeDefined());

    // A new process: same stored state, started by the redirect link
    const second = setup({ server, keystore: first.keystore, storage: first.localStore });
    const account = await second.service.resumeSignIn(sent);
    expect(account.email).toBe("test.user@example.com");
    expect((await second.service.status()).signedIn).toBe(true);
  });

  it("ignores a link when no sign-in was started", async () => {
    const { service } = setup();
    expect(await service.resumeSignIn(`${LOOPBACK}/?code=x&state=y`)).toBeNull();
  });
});

describe("resumeSignInOnStart (the app was started by the sign-in redirect)", () => {
  const LINK = "eu.noteberg.app://oauth/microsoft?code=abc&state=xyz";
  const account = { email: "test.user@example.com" };

  it("does nothing on desktop, and does not even look for a link", async () => {
    const getLinks = vi.fn();
    const result = await resumeSignInOnStart({ onAndroid: false, getLinks, service: () => ({}) });
    expect(result).toBeNull();
    expect(getLinks).not.toHaveBeenCalled();
  });

  it("does nothing on Android when the app was not started by a link", async () => {
    const resumeSignIn = vi.fn();
    expect(
      await resumeSignInOnStart({
        onAndroid: true,
        getLinks: async () => null,
        service: () => ({ resumeSignIn }),
      }),
    ).toBeNull();
    expect(resumeSignIn).not.toHaveBeenCalled();
  });

  it("ignores a link that is not the sign-in redirect", async () => {
    const resumeSignIn = vi.fn();
    const result = await resumeSignInOnStart({
      onAndroid: true,
      getLinks: async () => ["eu.noteberg.app://share/x", "https://example.com/?code=1"],
      service: () => ({ resumeSignIn }),
    });
    expect(result).toBeNull();
    expect(resumeSignIn).not.toHaveBeenCalled();
  });

  it("finishes the pending sign-in with the link that started the app", async () => {
    const resumeSignIn = vi.fn(async () => account);
    const result = await resumeSignInOnStart({
      onAndroid: true,
      getLinks: async () => [LINK],
      service: () => ({ resumeSignIn }),
    });
    expect(resumeSignIn).toHaveBeenCalledWith(LINK);
    expect(result).toBe(account);
  });

  it("does not stop the app from starting when the sign-in cannot be finished", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await resumeSignInOnStart({
      onAndroid: true,
      getLinks: async () => [LINK],
      service: () => ({
        resumeSignIn: async () => {
          throw new Error("Microsoft refused");
        },
      }),
    });
    expect(result).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("platform upload sizing", () => {
  it("uses smaller upload sessions and 1.25 MiB chunks on Android than on desktop", async () => {
    const size = 1.5 * 1024 * 1024;
    const payload = new Blob([new Uint8Array(size).fill(42)]);

    const androidServer = new MockGraphServer();
    const android = setup({ server: androidServer, platform: "android" });
    await android.service.signIn();
    await android.service.setUpPlain();
    androidServer.seedFolder("/NoteBerg/notebooks/nb1/notes");
    await android.service.provider.write("/NoteBerg/notebooks/nb1/notes/android.bin", payload);
    const androidChunks = androidServer.requests.filter((r) => r.host === "upload.example");
    expect(androidChunks.map((r) => r.headers["content-range"])).toEqual([
      `bytes 0-${4 * 327_680 - 1}/${size}`,
      `bytes ${4 * 327_680}-${size - 1}/${size}`,
    ]);

    const desktopServer = new MockGraphServer();
    const desktop = setup({ server: desktopServer, platform: "desktop" });
    await desktop.service.signIn();
    await desktop.service.setUpPlain();
    desktopServer.seedFolder("/NoteBerg/notebooks/nb1/notes");
    await desktop.service.provider.write("/NoteBerg/notebooks/nb1/notes/desktop.bin", payload);
    expect(desktopServer.requests.some((r) => r.host === "upload.example")).toBe(false);
  });
});
