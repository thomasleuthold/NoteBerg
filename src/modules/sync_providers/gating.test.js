/**
 * What the active provider's capabilities switch on and off. Everything here
 * reads capability flags, never a provider's name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCurrentUserId, isAuthenticated } from "../nextcloudSync.js";
import { isForeignGuardActive, isSharingEnabled, SHARING_PREF_KEY } from "../sharing/enabled.js";
import { registerProvider, resetRegistryForTests, setActiveProviderId } from "./registry.js";
import { CAPABILITY_KEYS } from "./SyncProvider.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../masterPassword.js", () => ({
  isAppUnlocked: vi.fn(() => false),
  getEncryptionKey: vi.fn(() => null),
}));
vi.mock("../encryption.js", () => ({ decryptObject: vi.fn() }));
const getSecureCredential = vi.fn(async () => null);
vi.mock("../secureStorage.js", () => ({
  getSecureCredential: (...args) => getSecureCredential(...args),
  saveSecureCredential: vi.fn(async () => {}),
  deleteSecureCredential: vi.fn(async () => {}),
}));

function provider(id, { authenticated = true, ...capabilities } = {}) {
  const fn = async () => {};
  return {
    id,
    capabilities: {
      ...Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, false])),
      ...capabilities,
    },
    isAuthenticated: async () => authenticated,
    read: fn,
    write: fn,
    remove: fn,
    mkdir: fn,
    list: fn,
    listFolders: fn,
    listTree: fn,
    etagOf: fn,
  };
}

beforeEach(() => {
  localStorage.clear();
  getSecureCredential.mockReset();
  getSecureCredential.mockResolvedValue(null);
  resetRegistryForTests();
});
afterEach(() => resetRegistryForTests());

describe("sign-in state", () => {
  it("is the active provider's, not Nextcloud's", async () => {
    registerProvider("signedIn", () => provider("signedIn", { authenticated: true }));
    registerProvider("signedOut", () => provider("signedOut", { authenticated: false }));

    setActiveProviderId("signedIn");
    expect(await isAuthenticated()).toBe(true);
    setActiveProviderId("signedOut");
    expect(await isAuthenticated()).toBe(false);
  });

  it("throws provider-agnostic 'Not authenticated' error when sync operations run signed out", async () => {
    const ncSync = await import("../nextcloudSync.js");
    registerProvider("signedOut", () => provider("signedOut", { authenticated: false }));
    setActiveProviderId("signedOut");

    for (const call of [
      () => ncSync.fullSync([], []),
      () => ncSync.downloadAllData([], []),
      () => ncSync.deleteRemoteNote("n1", "nb1"),
    ]) {
      let err = null;
      try {
        await call();
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe("Not authenticated");
      expect(err.message).not.toMatch(/Nextcloud/i);
    }
  });
});

describe("notebook sharing", () => {
  beforeEach(() => localStorage.setItem(SHARING_PREF_KEY, "true"));

  it("is available while the provider can share", () => {
    registerProvider("sharer", () => provider("sharer", { sharing: true }));
    setActiveProviderId("sharer");
    expect(isSharingEnabled()).toBe(true);
    expect(isForeignGuardActive()).toBe(true);
  });

  it("is off for a provider that cannot share, whatever the user's earlier choice was", () => {
    registerProvider("plain", () => provider("plain", { sharing: false }));
    setActiveProviderId("plain");
    expect(isSharingEnabled()).toBe(false);
    // Nobody else's files can be mounted in a tree that has no sharing
    expect(isForeignGuardActive()).toBe(false);
  });

  it("comes back with the provider that can share, and the choice was kept", () => {
    registerProvider("plain", () => provider("plain"));
    setActiveProviderId("plain");
    expect(isSharingEnabled()).toBe(false);
    setActiveProviderId("nextcloud");
    expect(isSharingEnabled()).toBe(true);
  });
});

describe("live sync of the open note", () => {
  it("does not run for a provider without live sync, even with sharing on", async () => {
    const { liveSyncOpenNote } = await import("../liveNoteSync.js");
    localStorage.setItem(SHARING_PREF_KEY, "true");
    registerProvider("noLive", () => provider("noLive", { sharing: true, liveSync: false }));
    setActiveProviderId("noLive");
    const result = await liveSyncOpenNote({
      noteId: "n1",
      notebookId: "nb1",
      ask: vi.fn(),
      view: vi.fn(),
      isIdle: () => true,
    });
    expect(result).toEqual({ outcome: "skipped" });
  });
});

describe("provider isolation during sync and user attribution", () => {
  it("uses the active provider's user id and never touches Nextcloud credentials when another provider is active", async () => {
    getSecureCredential.mockResolvedValue(
      JSON.stringify({
        serverUrl: "https://cloud.example.com",
        loginName: "nc-user",
        appPassword: "pw",
      }),
    );
    registerProvider("other", () => ({
      ...provider("other"),
      getUserId: async () => "user@onedrive.example",
    }));
    registerProvider("anon", () => provider("anon"));

    setActiveProviderId("other");
    expect(await getCurrentUserId()).toBe("user@onedrive.example");
    expect(getSecureCredential).not.toHaveBeenCalled();

    setActiveProviderId("anon");
    expect(await getCurrentUserId()).toBeNull();
    expect(getSecureCredential).not.toHaveBeenCalled();
  });

  it("pins the active provider for the duration of a fullSync pass even if the active provider changes mid-pass", async () => {
    const { fullSync } = await import("../nextcloudSync.js");
    const first = {
      ...provider("first"),
      listTree: vi.fn(async () => {
        // Simulate switching providers mid-pass while listing is in flight
        setActiveProviderId("second");
        return [];
      }),
      mkdir: vi.fn(async () => true),
      write: vi.fn(async () => "etag-1"),
      list: vi.fn(async () => []),
      read: vi.fn(async () => ({ content: null, etag: null })),
      getUserId: async () => "first-user",
    };
    const second = {
      ...provider("second"),
      listTree: vi.fn(async () => []),
      mkdir: vi.fn(async () => true),
      write: vi.fn(async () => "etag-2"),
      list: vi.fn(async () => []),
      read: vi.fn(async () => ({ content: null, etag: null })),
      getUserId: async () => "second-user",
    };
    registerProvider("first", () => first);
    registerProvider("second", () => second);
    setActiveProviderId("first");

    const nb = { id: "nb1", title: "NB", modified: 100, synced: false, lastSyncedEtag: null };
    await fullSync([nb], []);

    expect(first.mkdir).toHaveBeenCalled();
    expect(first.write).toHaveBeenCalled();
    expect(second.mkdir).not.toHaveBeenCalled();
    expect(second.write).not.toHaveBeenCalled();
  });

  it("sends every read, write and delete of a pinned operation to its own provider, not the active one", async () => {
    const { deleteRemoteNote } = await import("../nextcloudSync.js");
    const make = (id) => ({
      ...provider(id),
      read: vi.fn(async () => ({ content: null, etag: null })),
      write: vi.fn(async () => "etag"),
      remove: vi.fn(async () => true),
    });
    const first = make("first");
    const second = make("second");
    registerProvider("first", () => first);
    registerProvider("second", () => second);
    setActiveProviderId("second"); // the active one changed after the operation began

    await deleteRemoteNote("n1", "nb1", first);

    expect(first.read).toHaveBeenCalled(); // the tombstone is read,
    expect(first.write).toHaveBeenCalled(); // written,
    expect(first.remove).toHaveBeenCalled(); // and the note removed
    expect(second.read).not.toHaveBeenCalled();
    expect(second.write).not.toHaveBeenCalled();
    expect(second.remove).not.toHaveBeenCalled();
  });
});
