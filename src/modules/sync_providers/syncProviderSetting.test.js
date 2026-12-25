/**
 * Which sync provider this device uses: remembered per device, applied at
 * startup, and switched without carrying the old server's sync state over.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHARING_PREF_EVENT } from "../sharing/enabled.js";
import {
  getActiveProviderId,
  getProvider,
  listProviderIds,
  registerProvider,
  resetRegistryForTests,
} from "./registry.js";
import {
  getSavedProviderId,
  initSyncProvider,
  loadCloudService,
  PROVIDER_PREF_KEY,
  SYNC_PROVIDERS,
  switchProvider,
} from "./syncProviderSetting.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../secureStorage.js", () => ({
  getSecureCredential: vi.fn(async () => null),
  saveSecureCredential: vi.fn(async () => {}),
  deleteSecureCredential: vi.fn(async () => {}),
}));
const resetSyncState = vi.fn(async () => {});
vi.mock("../storage.js", () => ({ resetSyncState: (...args) => resetSyncState(...args) }));
const suspendAutoSync = vi.fn();
const resumeAutoSync = vi.fn();
vi.mock("../autoSync.js", () => ({
  suspendAutoSync: (...args) => suspendAutoSync(...args),
  resumeAutoSync: (...args) => resumeAutoSync(...args),
}));
const whenSyncIdle = vi.fn(async () => {});
// Runs the callback as the exclusive sync, like the real one; null while "a sync" runs
let exclusiveBusy = false;
vi.mock("../sync.js", () => ({
  whenSyncIdle: (...args) => whenSyncIdle(...args),
  runExclusiveSync: async (fn) => {
    if (exclusiveBusy) return null;
    inSlot = true;
    try {
      return await fn();
    } finally {
      inSlot = false;
    }
  },
  resetLastSyncResult: () => forget("lastSyncResult"),
}));
// What the session learned from the account: each reset is recorded here, marked
// when it happened outside the sync slot (where a sync could fill it again)
let inSlot = false;
const forgotten = [];
const forget = (what) => forgotten.push(inSlot ? what : `${what} (outside the slot)`);
vi.mock("../sharing/ownerShares.js", () => ({
  resetOwnerShares: () => forget("ownerShares"),
}));
vi.mock("../sharing/invitations.js", () => ({
  resetInvitations: () => forget("invitations"),
}));
vi.mock("../sharing/nativeSharing.js", () => ({
  resetSharingSession: () => forget("sharingSession"),
}));
const getOneDriveService = vi.fn(() => ({ provider: fakeProvider("onedrive") }));
vi.mock("./onedrive/onedriveService.js", () => ({
  getOneDriveService: (...args) => getOneDriveService(...args),
}));

const getGoogleDriveService = vi.fn(() => ({ provider: fakeProvider("googledrive") }));
vi.mock("./googledrive/googleDriveService.js", () => ({
  getGoogleDriveService: (...args) => getGoogleDriveService(...args),
}));

function fakeProvider(id) {
  const fn = async () => {};
  const capabilities = Object.fromEntries(
    [
      "sharing",
      "liveSync",
      "conditionalWrite",
      "strongEtag",
      "mtimeControl",
      "deltaListing",
      "resumableUpload",
      "retriesTransient",
    ].map((k) => [k, false]),
  );
  return {
    id,
    capabilities,
    isAuthenticated: fn,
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
  forgotten.length = 0;
  resetSyncState.mockReset();
  resetSyncState.mockResolvedValue(undefined);
  suspendAutoSync.mockReset();
  resumeAutoSync.mockReset();
  exclusiveBusy = false;
  whenSyncIdle.mockReset();
  whenSyncIdle.mockResolvedValue(undefined);
  getOneDriveService.mockClear();
  getGoogleDriveService.mockClear();
  resetRegistryForTests();
  registerProvider("onedrive", () => fakeProvider("onedrive"));
});
afterEach(() => resetRegistryForTests());

describe("the saved choice", () => {
  it("is Nextcloud until the user chooses otherwise", () => {
    expect(getSavedProviderId()).toBe("nextcloud");
  });

  it("falls back to Nextcloud for something that is not a provider, e.g. after a downgrade", () => {
    localStorage.setItem(PROVIDER_PREF_KEY, "dropbox");
    expect(getSavedProviderId()).toBe("nextcloud");
  });

  it("is applied at startup", async () => {
    localStorage.setItem(PROVIDER_PREF_KEY, "onedrive");
    await initSyncProvider();
    expect(getActiveProviderId()).toBe("onedrive");
  });

  it("does not need the OneDrive code to start with Nextcloud", async () => {
    resetRegistryForTests(); // clear pre-registered onedrive so real lazy-loading is exercised
    await initSyncProvider();
    expect(getActiveProviderId()).toBe("nextcloud");
    expect(listProviderIds()).toEqual(["nextcloud"]);
    expect(getOneDriveService).not.toHaveBeenCalled();
  });

  it("loads and registers OneDrive only when OneDrive is the saved provider", async () => {
    resetRegistryForTests();
    localStorage.setItem(PROVIDER_PREF_KEY, "onedrive");
    expect(getSavedProviderId()).toBe("onedrive");
    await initSyncProvider();
    expect(getActiveProviderId()).toBe("onedrive");
    expect(listProviderIds()).toEqual(["nextcloud", "onedrive"]);
    expect(getProvider().id).toBe("onedrive");
    expect(getOneDriveService).toHaveBeenCalledTimes(1);
  });

  it("loads and registers OneDrive on demand when switching to it", async () => {
    resetRegistryForTests();
    expect(listProviderIds()).toEqual(["nextcloud"]);
    await switchProvider("onedrive");
    expect(getActiveProviderId()).toBe("onedrive");
    expect(listProviderIds()).toEqual(["nextcloud", "onedrive"]);
    expect(getProvider().id).toBe("onedrive");
    expect(getOneDriveService).toHaveBeenCalledTimes(1);
  });
});

describe("the providers on offer", () => {
  it("are Nextcloud, OneDrive and Google Drive, the last two as cloud providers named after their company", () => {
    expect(SYNC_PROVIDERS.map((p) => [p.id, p.label, p.company, p.cloud])).toEqual([
      ["nextcloud", "Nextcloud", undefined, undefined],
      ["onedrive", "OneDrive", "Microsoft", true],
      ["googledrive", "Google Drive", "Google", true],
    ]);
  });

  it("hands out the account service of a cloud provider, and refuses anything else", async () => {
    expect((await loadCloudService("onedrive")).provider.id).toBe("onedrive");
    expect((await loadCloudService("googledrive")).provider.id).toBe("googledrive");
    await expect(loadCloudService("nextcloud")).rejects.toThrow(/not a cloud sync provider/i);
    await expect(loadCloudService("dropbox")).rejects.toThrow(/not a cloud sync provider/i);
  });
});

describe("Google Drive", () => {
  it("is loaded and registered only when it is the saved provider", async () => {
    resetRegistryForTests();
    await initSyncProvider();
    expect(getGoogleDriveService).not.toHaveBeenCalled(); // not needed to start with Nextcloud

    localStorage.setItem(PROVIDER_PREF_KEY, "googledrive");
    expect(getSavedProviderId()).toBe("googledrive");
    await initSyncProvider();
    expect(getActiveProviderId()).toBe("googledrive");
    expect(listProviderIds()).toEqual(["nextcloud", "googledrive"]);
    expect(getProvider().id).toBe("googledrive");
    expect(getGoogleDriveService).toHaveBeenCalledTimes(1);
    expect(getOneDriveService).not.toHaveBeenCalled();
  });

  it("is loaded on demand when switching to it, forgetting the old server's sync state first", async () => {
    resetRegistryForTests();
    await switchProvider("googledrive");
    expect(resetSyncState).toHaveBeenCalledTimes(1);
    expect(getActiveProviderId()).toBe("googledrive");
    expect(localStorage.getItem(PROVIDER_PREF_KEY)).toBe("googledrive");
    expect(getProvider().id).toBe("googledrive");
  });

  it("can be switched to from OneDrive and back", async () => {
    await switchProvider("onedrive");
    await switchProvider("googledrive");
    expect(getActiveProviderId()).toBe("googledrive");
    await switchProvider("onedrive");
    expect(getActiveProviderId()).toBe("onedrive");
    expect(resetSyncState).toHaveBeenCalledTimes(3); // every switch starts from "nothing uploaded yet"
  });
});

describe("switching", () => {
  it("makes the new provider the active one and remembers it", async () => {
    await switchProvider("onedrive");
    expect(getActiveProviderId()).toBe("onedrive");
    expect(localStorage.getItem(PROVIDER_PREF_KEY)).toBe("onedrive");
  });

  it("forgets the old server's sync state first, so everything counts as new on the new one", async () => {
    const order = [];
    resetSyncState.mockImplementation(async () => void order.push("reset"));
    const listener = () => order.push("event");
    window.addEventListener("sync-provider-changed", listener);
    await switchProvider("onedrive");
    window.removeEventListener("sync-provider-changed", listener);
    expect(order).toEqual(["reset", "event"]);
    expect(getActiveProviderId()).toBe("onedrive");
  });

  it("changes nothing when the reset fails", async () => {
    resetSyncState.mockRejectedValueOnce(new Error("disk full"));
    await expect(switchProvider("onedrive")).rejects.toThrow(/disk full/);
    expect(getActiveProviderId()).toBe("nextcloud");
    expect(localStorage.getItem(PROVIDER_PREF_KEY)).toBeNull();
  });

  it("does nothing when the provider is already the active one", async () => {
    await switchProvider("nextcloud");
    expect(resetSyncState).not.toHaveBeenCalled();
  });

  it("refuses an unknown provider and keeps the current one", async () => {
    await expect(switchProvider("dropbox")).rejects.toThrow(/unknown/i);
    expect(getActiveProviderId()).toBe("nextcloud");
    expect(resetSyncState).not.toHaveBeenCalled();
  });

  it("tells the footer, which listens for authentication changes, as well", async () => {
    const heard = [];
    const onAuth = () => heard.push("auth");
    const onProvider = (e) => heard.push(`provider:${e.detail.id}`);
    window.addEventListener("nextcloud-auth-changed", onAuth);
    window.addEventListener("sync-provider-changed", onProvider);
    await switchProvider("onedrive");
    window.removeEventListener("nextcloud-auth-changed", onAuth);
    window.removeEventListener("sync-provider-changed", onProvider);
    expect(heard).toEqual(expect.arrayContaining(["auth", "provider:onedrive"]));
  });

  it("suspends auto-sync and waits for any active sync to finish before resetting and switching", async () => {
    const order = [];
    let finishIdle;
    suspendAutoSync.mockImplementation(() => order.push("suspend"));
    whenSyncIdle.mockImplementation(
      () =>
        new Promise((resolve) => {
          order.push("waitIdle:start");
          finishIdle = () => {
            order.push("waitIdle:done");
            resolve();
          };
        }),
    );
    resetSyncState.mockImplementation(async () => void order.push("reset"));
    resumeAutoSync.mockImplementation(() => order.push("resume"));

    const switching = switchProvider("onedrive");
    await vi.waitFor(() => expect(whenSyncIdle).toHaveBeenCalledTimes(1));
    expect(resetSyncState).not.toHaveBeenCalled();
    expect(getActiveProviderId()).toBe("nextcloud");

    finishIdle();
    await switching;
    expect(order).toEqual(["suspend", "waitIdle:start", "waitIdle:done", "reset", "resume"]);
    expect(getActiveProviderId()).toBe("onedrive");
  });

  it("waits again when another sync grabs the slot before the reset", async () => {
    exclusiveBusy = true;
    whenSyncIdle
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {
        exclusiveBusy = false;
      });
    await switchProvider("onedrive");
    expect(whenSyncIdle).toHaveBeenCalledTimes(2);
    expect(resetSyncState).toHaveBeenCalledTimes(1);
    expect(getActiveProviderId()).toBe("onedrive");
  });

  // Review 2026-12-02, #2: nothing listened to the switch, so the overview kept
  // Nextcloud's "shared" marks and invitations and the footer the old last sync
  it("forgets the old account's shares, invitations and last sync, while still holding the slot", async () => {
    await switchProvider("onedrive");
    expect([...forgotten].sort()).toEqual(
      ["invitations", "lastSyncResult", "ownerShares", "sharingSession"].sort(),
    );
  });

  it("forgets nothing when the switch fails", async () => {
    resetSyncState.mockRejectedValueOnce(new Error("disk full"));
    await expect(switchProvider("onedrive")).rejects.toThrow(/disk full/);
    expect(forgotten).toEqual([]);
  });

  it("forgets only once the slot is free, not while another sync holds it", async () => {
    exclusiveBusy = true;
    whenSyncIdle
      .mockImplementationOnce(async () => {
        expect(forgotten).toEqual([]);
      })
      .mockImplementationOnce(async () => {
        expect(forgotten).toEqual([]);
        exclusiveBusy = false;
      });
    await switchProvider("onedrive");
    expect(forgotten).toContain("ownerShares");
  });

  it("tells the overview and an open note, whose live look depends on sharing being in effect", async () => {
    const heard = [];
    const onSharing = (e) => heard.push(`sharing:${e.detail.enabled}`);
    const onData = () => heard.push("datachange");
    localStorage.setItem("sharing_enabled", "true");
    window.addEventListener(SHARING_PREF_EVENT, onSharing);
    window.addEventListener("datachange", onData);
    await switchProvider("onedrive"); // a provider that cannot share
    window.removeEventListener(SHARING_PREF_EVENT, onSharing);
    window.removeEventListener("datachange", onData);
    expect(heard).toEqual(expect.arrayContaining(["sharing:false", "datachange"]));
  });

  it("always resumes auto-sync when switching fails", async () => {
    resetSyncState.mockRejectedValueOnce(new Error("boom"));
    await expect(switchProvider("onedrive")).rejects.toThrow(/boom/);
    expect(suspendAutoSync).toHaveBeenCalledTimes(1);
    expect(resumeAutoSync).toHaveBeenCalledTimes(1);
  });
});
