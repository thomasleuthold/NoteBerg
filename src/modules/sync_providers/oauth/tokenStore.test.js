/**
 * The OAuth session of one provider: refresh token in the keystore, access token
 * in memory, refreshed on demand. The rules come from how Microsoft behaves
 * (found in the spike): the refresh token ROTATES on every refresh.
 */
import { describe, expect, it, vi } from "vitest";
import { createMemoryKeystore } from "../__contract__/memoryKeystore.js";
import { createChunkedSecrets } from "./secureChunks.js";
import { createTokenStore } from "./tokenStore.js";

const ACCOUNT = { id: "u1", name: "Thomas", email: "t@example.com" };
const stored = (keystore) => [...keystore.map.values()].join("");

function setup({ refresh, keystore = createMemoryKeystore(), now = { t: 1_000_000 } } = {}) {
  const refreshTokens =
    refresh ??
    vi.fn(async (token) => ({
      access_token: `access-after-${token}`,
      refresh_token: `${token}+`,
      expires_in: 3600,
    }));
  const store = createTokenStore({
    storageKey: "onedrive",
    secrets: createChunkedSecrets(keystore),
    refreshTokens,
    now: () => now.t,
  });
  return { store, refreshTokens, keystore, now };
}

const signIn = (store, over = {}) =>
  store.setSession({
    accessToken: "access-0",
    refreshToken: "refresh-0",
    expiresInSeconds: 3600,
    account: ACCOUNT,
    ...over,
  });

describe("token store", () => {
  it("is signed out until a session is set, and says so when asked for a token", async () => {
    const { store } = setup();
    expect(await store.isSignedIn()).toBe(false);
    await expect(store.getAccessToken()).rejects.toThrow(/not authenticated/i);
  });

  it("keeps the refresh token and account in the keystore, and never the access token", async () => {
    const { store, keystore } = setup();
    await signIn(store);
    expect(stored(keystore)).toContain("refresh-0");
    expect(stored(keystore)).toContain("t@example.com");
    expect(stored(keystore)).not.toContain("access-0");
    expect(await store.isSignedIn()).toBe(true);
    expect((await store.getAccount()).email).toBe("t@example.com");
  });

  it("hands out the access token without refreshing while it is valid", async () => {
    const { store, refreshTokens } = setup();
    await signIn(store);
    expect(await store.getAccessToken()).toBe("access-0");
    expect(refreshTokens).not.toHaveBeenCalled();
  });

  it("refreshes shortly before the access token expires", async () => {
    const { store, refreshTokens, now } = setup();
    await signIn(store);
    now.t += 3600_000 - 30_000; // 30 s left: inside the safety margin
    expect(await store.getAccessToken()).toBe("access-after-refresh-0");
    expect(refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("holds the rotated refresh token in the keystore when it returns the new access token", async () => {
    const { store, keystore, now } = setup();
    await signIn(store);
    now.t += 3600_000;
    await store.getAccessToken();
    expect(stored(keystore)).toContain("refresh-0+");
    expect(stored(keystore)).not.toContain('"refresh-0"');
  });

  it("does not use the new tokens when saving the rotated refresh token fails", async () => {
    const keystore = createMemoryKeystore();
    const { store, now } = setup({ keystore });
    await signIn(store);
    now.t += 3600_000;
    const realSave = keystore.save;
    keystore.save = async () => {
      throw new Error("keystore is locked");
    };
    await expect(store.getAccessToken()).rejects.toThrow(/keystore is locked/);
    keystore.save = realSave;
    // The old refresh token is still what is stored
    expect(stored(keystore)).toContain("refresh-0");
    expect(stored(keystore)).not.toContain("refresh-0+");
  });

  it("runs one refresh when many requests need a token at once", async () => {
    let calls = 0;
    const refresh = vi.fn(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return { access_token: `fresh-${calls}`, refresh_token: `r-${calls}`, expires_in: 3600 };
    });
    const { store, now } = setup({ refresh });
    await signIn(store);
    now.t += 3600_000;
    const tokens = await Promise.all(Array.from({ length: 8 }, () => store.getAccessToken()));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(new Set(tokens)).toEqual(new Set(["fresh-1"]));
  });

  it("refreshes on request even when the access token has not expired (after a 401)", async () => {
    const { store, refreshTokens } = setup();
    await signIn(store);
    expect(await store.getAccessToken({ forceRefresh: true })).toBe("access-after-refresh-0");
    expect(refreshTokens).toHaveBeenCalledTimes(1);
  });

  it("needs a new sign-in when the refresh token is rejected, and keeps the account to show", async () => {
    const refresh = vi.fn(async () => {
      const error = new Error("The refresh token has expired");
      error.code = "invalid_grant";
      throw error;
    });
    const { store, now } = setup({ refresh });
    await signIn(store);
    now.t += 3600_000;
    await expect(store.getAccessToken()).rejects.toMatchObject({ code: "reauth_required" });
    expect(await store.isSignedIn()).toBe(false);
    expect(await store.needsReauth()).toBe(true);
    expect((await store.getAccount()).email).toBe("t@example.com");
    await expect(store.getAccessToken()).rejects.toMatchObject({ code: "reauth_required" });
  });

  it("stays signed in when a refresh fails for a reason that may pass (no network)", async () => {
    const refresh = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValue({ access_token: "ok", refresh_token: "r2", expires_in: 3600 });
    const { store, now } = setup({ refresh });
    await signIn(store);
    now.t += 3600_000;
    await expect(store.getAccessToken()).rejects.toThrow(/network/i);
    expect(await store.isSignedIn()).toBe(true);
    expect(await store.getAccessToken()).toBe("ok");
  });

  it("forgets everything on sign-out, every keystore entry included", async () => {
    const { store, keystore } = setup();
    await signIn(store, { refreshToken: "r".repeat(4000) });
    await store.signOut();
    expect(keystore.map.size).toBe(0);
    expect(await store.isSignedIn()).toBe(false);
  });

  it("holds a refresh token longer than the keystore's limit", async () => {
    const long = "R".repeat(3000);
    const { store, keystore } = setup();
    await signIn(store, { refreshToken: long });
    const reloaded = createTokenStore({
      storageKey: "onedrive",
      secrets: createChunkedSecrets(keystore),
      refreshTokens: vi.fn(async (token) => ({
        access_token: `a-${token.length}`,
        refresh_token: token,
        expires_in: 3600,
      })),
      now: () => 1_000_000 + 3600_000,
    });
    expect(await reloaded.getAccessToken()).toBe("a-3000");
  });

  it("is signed in again after a restart (a second store on the same keystore)", async () => {
    const { store, keystore } = setup();
    await signIn(store);
    const second = setup({ keystore }).store;
    expect(await second.isSignedIn()).toBe(true);
    expect((await second.getAccount()).name).toBe("Thomas");
  });

  it("does not resurrect the session when signOut happens while a refresh is in flight", async () => {
    let finishRefresh;
    const refresh = vi.fn(
      () =>
        new Promise((resolve) => {
          finishRefresh = resolve;
        }),
    );
    const { store, keystore, now } = setup({ refresh });
    await signIn(store);
    now.t += 3600_000;

    const pending = store.getAccessToken();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await store.signOut();

    finishRefresh({
      access_token: "zombie-access",
      refresh_token: "zombie-refresh",
      expires_in: 3600,
    });
    await expect(pending).rejects.toMatchObject({ code: "not_signed_in" });
    expect(await store.isSignedIn()).toBe(false);
    expect(keystore.map.size).toBe(0);
  });

  it("does not mark needsReauth when an in-flight refresh fails with invalid_grant after signOut", async () => {
    let rejectRefresh;
    const refresh = vi.fn(
      () =>
        new Promise((_, reject) => {
          rejectRefresh = reject;
        }),
    );
    const { store, keystore, now } = setup({ refresh });
    await signIn(store);
    now.t += 3600_000;

    const pending = store.getAccessToken();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await store.signOut();

    const err = new Error("revoked");
    err.code = "invalid_grant";
    rejectRefresh(err);
    await expect(pending).rejects.toMatchObject({ code: "not_signed_in" });
    expect(await store.needsReauth()).toBe(false);
    expect(await store.getAccount()).toBeNull();
    expect(keystore.map.size).toBe(0);
  });

  it("does not write a rotated token back when signOut lands while it is being saved", async () => {
    const inner = createMemoryKeystore();
    let releaseSave = null;
    let holdSaves = false;
    const keystore = {
      ...inner,
      map: inner.map,
      get: (k) => inner.get(k),
      remove: (k) => inner.remove(k),
      save: async (k, v) => {
        if (holdSaves) await new Promise((r) => (releaseSave = r));
        return inner.save(k, v);
      },
    };
    const { store, now } = setup({ keystore });
    await signIn(store);
    now.t += 3600_000;

    holdSaves = true;
    const pending = store.getAccessToken();
    await vi.waitFor(() => expect(releaseSave).not.toBeNull());
    holdSaves = false;
    const out = store.signOut();
    releaseSave();
    await out;

    await expect(pending).rejects.toMatchObject({ code: "not_signed_in" });
    expect(await store.isSignedIn()).toBe(false);
    expect(inner.map.size).toBe(0);
  });

  it("still shares one refresh after a stale one finished (a stale refresh must not clear the newer in-flight)", async () => {
    const pending = [];
    const refresh = vi.fn(() => new Promise((resolve) => pending.push(resolve)));
    const { store, now } = setup({ refresh });
    await signIn(store);
    now.t += 3600_000;

    const stale = store.getAccessToken();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await store.signOut();
    await signIn(store);
    now.t += 3600_000;

    const current = store.getAccessToken();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));

    // The stale refresh ends first; a caller arriving now must join the second one
    pending[0]({ access_token: "stale", refresh_token: "stale-r", expires_in: 3600 });
    await expect(stale).rejects.toMatchObject({ code: "not_signed_in" });
    const joiner = store.getAccessToken();
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(2);

    pending[1]({ access_token: "fresh", refresh_token: "fresh-r", expires_in: 3600 });
    expect(await current).toBe("fresh");
    expect(await joiner).toBe("fresh");
  });

  it("keeps a long rotated refresh token intact if saving a chunk fails midway", async () => {
    const longOld = "O".repeat(3000);
    const longNew = "N".repeat(3000);
    const keystore = createMemoryKeystore();
    const { store, now } = setup({
      keystore,
      refresh: vi.fn(async () => ({
        access_token: "fresh-access",
        refresh_token: longNew,
        expires_in: 3600,
      })),
    });
    await signIn(store, { refreshToken: longOld });
    now.t += 3600_000;

    const realSave = keystore.save;
    let saves = 0;
    keystore.save = async (k, v) => {
      saves++;
      if (saves === 2) throw new Error("keystore write failed on chunk 2");
      return realSave(k, v);
    };

    await expect(store.getAccessToken()).rejects.toThrow(/chunk 2/);
    keystore.save = realSave;

    const refreshSpy = vi.fn(async (token) => ({
      access_token: "ok",
      refresh_token: token,
      expires_in: 3600,
    }));
    const reloaded = setup({ keystore, refresh: refreshSpy }).store;
    expect(await reloaded.isSignedIn()).toBe(true);
    await reloaded.getAccessToken();
    expect(refreshSpy).toHaveBeenCalledWith(longOld);
  });
});
