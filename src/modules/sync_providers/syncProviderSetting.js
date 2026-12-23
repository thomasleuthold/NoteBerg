/**
 * Which sync provider this device uses.
 *
 * The choice is per device and kept in localStorage, like the sharing preference
 * (sharing/enabled.js): sync code reads it synchronously. The provider registry
 * (registry.js) is pure; this module is what tells it, at startup and when the
 * user switches.
 */

import { isSharingEnabled, SHARING_PREF_EVENT } from "../sharing/enabled.js";
import { resetSyncState } from "../storage.js";
import {
  DEFAULT_PROVIDER_ID,
  getActiveProviderId,
  listProviderIds,
  registerProvider,
  setActiveProviderId,
} from "./registry.js";

export const PROVIDER_PREF_KEY = "sync_provider";

/**
 * The providers a user can pick. A `cloud` provider signs in with an account of a company
 * (`company` names it in the settings texts); the brand names are not translated.
 */
export const SYNC_PROVIDERS = Object.freeze([
  Object.freeze({ id: DEFAULT_PROVIDER_ID, label: "Nextcloud" }),
  Object.freeze({ id: "onedrive", label: "OneDrive", company: "Microsoft", cloud: true }),
  Object.freeze({ id: "googledrive", label: "Google Drive", company: "Google", cloud: true }),
]);

const KNOWN_PROVIDER_IDS = new Set(SYNC_PROVIDERS.map((p) => p.id));

/**
 * The account service of a cloud provider (sign in, passphrase, test, sign out), loaded on
 * demand: a provider nobody selected costs nothing at startup.
 * @param {string} id
 */
export async function loadCloudService(id) {
  if (id === "onedrive") {
    return (await import("./onedrive/onedriveService.js")).getOneDriveService();
  }
  if (id === "googledrive") {
    return (await import("./googledrive/googleDriveService.js")).getGoogleDriveService();
  }
  throw new Error(`Not a cloud sync provider: ${id}`);
}

/** Lazily loads and registers non-built-in providers only when actually selected. */
async function ensureProviderRegistered(id) {
  if (listProviderIds().includes(id)) return;
  if (SYNC_PROVIDERS.some((p) => p.id === id && p.cloud)) {
    const service = await loadCloudService(id);
    if (!listProviderIds().includes(id)) registerProvider(id, () => service.provider);
  }
}

function read() {
  try {
    return localStorage.getItem(PROVIDER_PREF_KEY);
  } catch {
    return null;
  }
}

/** The saved provider; Nextcloud when nothing valid is saved. */
export function getSavedProviderId() {
  const saved = read();
  return saved && (KNOWN_PROVIDER_IDS.has(saved) || listProviderIds().includes(saved))
    ? saved
    : DEFAULT_PROVIDER_ID;
}

/** Apply the saved choice. Call once at startup, before anything syncs. */
export async function initSyncProvider() {
  const id = getSavedProviderId();
  await ensureProviderRegistered(id);
  setActiveProviderId(id);
}

/**
 * Switch to another provider.
 *
 * The sync state of the notes belongs to the server it came from, so it is reset
 * first (storage.resetSyncState): the next sync uploads everything to the new
 * provider. If that fails, nothing is switched.
 * @param {string} id
 */
export async function switchProvider(id) {
  await ensureProviderRegistered(id);
  if (!listProviderIds().includes(id)) throw new Error(`Unknown sync provider: ${id}`);
  if (id === getActiveProviderId()) return;

  const [{ suspendAutoSync, resumeAutoSync }, { runExclusiveSync, whenSyncIdle }] =
    await Promise.all([import("../autoSync.js"), import("../sync.js")]);
  suspendAutoSync();
  try {
    // Reset and switch while holding the sync slot, so no manual or note-close sync
    // can start in between; when one got in first, wait for it and try again.
    let switched = null;
    while (switched === null) {
      await whenSyncIdle();
      switched = await runExclusiveSync(async () => {
        await resetSyncState();
        setActiveProviderId(id);
        try {
          localStorage.setItem(PROVIDER_PREF_KEY, id);
        } catch (error) {
          console.warn("[Sync] Could not remember the sync provider:", error);
        }
        // Still holding the slot: no sync can fill the caches again before they are cleared
        await forgetAccountSession({ lastSyncResult: true });
        return true;
      });
    }
  } finally {
    resumeAutoSync();
  }
  announceAccountChange();
  window.dispatchEvent(new CustomEvent("sync-provider-changed", { detail: { id } }));
}

/**
 * Forget what this session learned from the account it synced with: who the own
 * notebooks are shared with, pending invitations and found shares (all Nextcloud's),
 * and, with `lastSyncResult`, the last sync's outcome. Kept, the overview would go
 * on showing "shared" marks and invitations (whose buttons call Nextcloud) under
 * another provider, and the footer the old server's last sync (review 2026-12-02, #2).
 * @param {{ lastSyncResult?: boolean }} [options]
 */
export async function forgetAccountSession({ lastSyncResult = false } = {}) {
  const [sync, ownerShares, invitations, nativeSharing] = await Promise.all([
    import("../sync.js"),
    import("../sharing/ownerShares.js"),
    import("../sharing/invitations.js"),
    import("../sharing/nativeSharing.js"),
  ]);
  ownerShares.resetOwnerShares();
  invitations.resetInvitations();
  nativeSharing.resetSharingSession();
  if (lastSyncResult) sync.resetLastSyncResult();
}

/**
 * Tell the UI that the account (or provider) changed: the footer (sign-in state),
 * the overview (marks, invitations, shared notebooks) and an open note, whose live
 * look runs only while sharing is in effect, which depends on the provider.
 */
export function announceAccountChange() {
  window.dispatchEvent(new CustomEvent("nextcloud-auth-changed"));
  window.dispatchEvent(
    new CustomEvent(SHARING_PREF_EVENT, { detail: { enabled: isSharingEnabled() } }),
  );
  window.dispatchEvent(new CustomEvent("datachange"));
}
