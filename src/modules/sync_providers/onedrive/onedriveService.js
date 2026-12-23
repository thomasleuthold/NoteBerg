/**
 * The OneDrive account as the rest of the app sees it.
 *
 * Puts the pieces together (the Graph provider, the OAuth session, the encryption
 * key and wrapper) and gives the settings screen what it needs: sign in and out,
 * the passphrase, a connection test, the app registration to sign in with.
 * `createOneDriveService` takes everything platform-specific as arguments, so it
 * is tested without Tauri; `getOneDriveService` is the instance the app uses.
 *
 * Sign-in state is the token store's (refresh token and account in the keystore).
 * The provider the engine syncs with is `service.provider`: OneDrive wrapped in
 * encryption, so it counts as signed out until the passphrase has been entered.
 */

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  deleteSecureCredential,
  getSecureCredential,
  saveSecureCredential,
} from "../../secureStorage.js";
import { createCloudService } from "../cloudService.js";
import { createMicrosoftAuth } from "../oauth/microsoftAuth.js";
import { createRedirectReceiver } from "../oauth/redirectReceiver.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createTokenStore } from "../oauth/tokenStore.js";
import { createGraphClient } from "./graphClient.js";
import { noOriginFetch } from "./http.js";
import { createOneDriveProvider } from "./onedriveProvider.js";

const SESSION_KEY = "onedrive_session";
const CONFIG_KEY = "onedrive_config";
const PENDING_KEY = "onedrive_pending";
// What this device follows for the folder: "encrypted" or "plain". Not a secret.
const MODE_KEY = "onedrive_mode";

// Smaller session threshold and chunks on Android to keep @tauri-apps/plugin-http's
// JSON IPC marshalling (~12x body size) well below WebView OOM/ANR limits.
export const ANDROID_CHUNK_SIZE = 1024 * 1024;
export const ANDROID_UPLOAD_CHUNK_BYTES = 4 * 327_680; // 1.25 MiB (multiple of 320 KiB)

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TENANT_WORDS = new Set(["common", "organizations", "consumers"]);
const TENANT_DOMAIN = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/**
 * @param {object} deps
 * @param {(url: string, init?: object) => Promise<Response>} deps.fetchImpl  the Tauri HTTP plugin's fetch
 * @param {{ get, save, remove }} deps.keystore  the OS keystore
 * @param {{ getItem, setItem, removeItem }} deps.storage  small non-secret settings (localStorage)
 * @param {(o: {platform: string}) => Promise<{redirectUri: string, wait: Function, cancel?: Function}>} deps.createReceiver
 * @param {(url: string) => Promise<void>} deps.openBrowser
 * @param {"desktop"|"android"} [deps.platform]
 * @param {number} [deps.iterations]  PBKDF2 rounds for a new passphrase
 * @param {number} [deps.retryDelayMs]
 * @param {() => number} [deps.now]
 */
export function createOneDriveService({
  fetchImpl,
  keystore,
  storage,
  createReceiver,
  openBrowser,
  platform = "desktop",
  iterations,
  retryDelayMs,
  now = Date.now,
}) {
  const http = noOriginFetch(fetchImpl);
  const secrets = createChunkedSecrets(keystore);

  // ─── the app registration (bring your own) ─────────────────────────────────
  function readJson(key) {
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  const getConfig = () => {
    const saved = readJson(CONFIG_KEY);
    return { clientId: saved?.clientId ?? "", authority: saved?.authority ?? "" };
  };

  const pendingStore = {
    get: async () => readJson(PENDING_KEY),
    set: async (value) => storage.setItem(PENDING_KEY, JSON.stringify(value)),
    clear: async () => storage.removeItem(PENDING_KEY),
  };

  // The registration is read when it is needed, so a change takes effect at the
  // next sign-in (it cannot change while signed in, see saveConfig)
  const auth = () =>
    createMicrosoftAuth({ http, store: tokenStore, config: getConfig(), pendingStore, now });

  const tokenStore = createTokenStore({
    storageKey: SESSION_KEY,
    secrets,
    refreshTokens: (refreshToken) => auth().refreshTokens(refreshToken),
    now,
  });
  const rawProvider = createOneDriveProvider({
    http,
    tokenStore,
    retryDelayMs,
    now,
    ...(platform === "android"
      ? { chunkSize: ANDROID_CHUNK_SIZE, uploadChunkBytes: ANDROID_UPLOAD_CHUNK_BYTES }
      : {}),
  });
  const accountGraph = createGraphClient({
    http,
    tokenStore,
    retryDelayMs,
    maxRetries: 0,
    now,
  });

  /**
   * Ask Microsoft whether the sign-in still works. A cached access token proves
   * nothing: the server may have revoked it. A 401 renews the token once, and if
   * the refresh token is no good either, that surfaces as "sign in again".
   */
  async function checkSignIn() {
    const response = await accountGraph.send(
      "GET",
      "https://graph.microsoft.com/v1.0/me?$select=id",
    );
    if (!response.ok) throw new Error(`Microsoft answered ${response.status}`);
    return null;
  }

  const cloud = createCloudService({
    providerId: "onedrive",
    displayName: "OneDrive",
    modeKey: MODE_KEY,
    rawProvider,
    tokenStore,
    secrets,
    storage,
    auth,
    pendingStore,
    createReceiver,
    openBrowser,
    checkSignIn,
    platform,
    iterations,
  });

  return {
    ...cloud,

    // ─── the app registration ────────────────────────────────────────────────
    /** The app registration saved for the sign-in; empty strings mean the built-in one. */
    getConfig,

    /**
     * Use another app registration (an organisation's own, or one's own).
     * @throws {Error} for an invalid value, or while signed in: the app folder of
     *   another registration is another folder
     */
    async saveConfig({ clientId = "", authority = "" }) {
      const id = clientId.trim();
      const tenant = authority.trim();
      if (id && !GUID.test(id)) throw new Error("The client ID must be a GUID (xxxxxxxx-xxxx-...)");
      if (
        tenant &&
        !(TENANT_WORDS.has(tenant) || GUID.test(tenant) || TENANT_DOMAIN.test(tenant))
      ) {
        throw new Error(
          "The tenant must be a tenant ID, a domain name, or common/organizations/consumers",
        );
      }
      if (await tokenStore.isSignedIn()) {
        throw new Error("Sign out of OneDrive before changing the app registration");
      }
      if (!id && !tenant) storage.removeItem(CONFIG_KEY);
      else storage.setItem(CONFIG_KEY, JSON.stringify({ clientId: id, authority: tenant }));
    },
  };
}

// ─── the instance the app uses ───────────────────────────────────────────────
let instance = null;

const isAndroid = () => typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);

function appStorage() {
  try {
    return window.localStorage;
  } catch {
    const map = new Map();
    return {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
      removeItem: (k) => void map.delete(k),
    };
  }
}

export function getOneDriveService() {
  if (!instance) {
    instance = createOneDriveService({
      fetchImpl: tauriFetch,
      keystore: {
        get: getSecureCredential,
        save: saveSecureCredential,
        remove: deleteSecureCredential,
      },
      storage: appStorage(),
      platform: isAndroid() ? "android" : "desktop",
      openBrowser: (url) => openUrl(url),
      createReceiver: ({ platform }) =>
        createRedirectReceiver({
          platform,
          // Loaded on demand: these exist only inside the app
          invoke: async (...args) => (await import("@tauri-apps/api/core")).invoke(...args),
          deepLink: {
            onOpenUrl: async (handler) =>
              (await import("@tauri-apps/plugin-deep-link")).onOpenUrl(handler),
            getCurrent: async () => (await import("@tauri-apps/plugin-deep-link")).getCurrent(),
          },
        }),
    });
  }
  return instance;
}

/**
 * Android may kill the app while the browser is open for the sign-in; the redirect
 * then starts it again. Call at startup: if a link of that kind started the app,
 * the pending sign-in is finished.
 *
 * @param {object} [options]  replaced in tests
 * @param {boolean} [options.onAndroid]
 * @param {() => Promise<string[]|null>} [options.getLinks]  the links that started the app
 * @param {() => {resumeSignIn: Function}} [options.service]
 * @returns {Promise<object|null>} the account when a sign-in was completed
 */
export async function resumeSignInOnStart({
  onAndroid = isAndroid(),
  getLinks = async () => (await import("@tauri-apps/plugin-deep-link")).getCurrent(),
  service = getOneDriveService,
} = {}) {
  if (!onAndroid) return null;
  try {
    const link = ((await getLinks()) ?? []).find((u) => u.startsWith("eu.noteberg.app://oauth/"));
    return link ? await service().resumeSignIn(link) : null;
  } catch (error) {
    console.warn("[OneDrive] Could not resume the sign-in:", error?.message ?? error);
    return null;
  }
}
