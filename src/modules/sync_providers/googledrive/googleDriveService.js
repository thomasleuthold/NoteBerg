/**
 * The Google Drive account as the rest of the app sees it: the Drive provider, the OAuth
 * session, the passphrase and the connection test, put together by the shared cloud service
 * (../cloudService.js). Only what is Google's lives here: the sign-in, the provider, and the
 * check that the sign-in still works.
 *
 * `createGoogleDriveService` takes everything platform-specific as arguments, so it is tested
 * without Tauri; `getGoogleDriveService` is the instance the app uses.
 *
 * Sign-in state is the token store's (refresh token and account in the keystore). The provider
 * the engine syncs with is `service.provider`: Drive wrapped in encryption (or not, as the
 * folder's first device chose).
 */

import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  deleteSecureCredential,
  getSecureCredential,
  saveSecureCredential,
} from "../../secureStorage.js";
import { createCloudService } from "../cloudService.js";
import { createGoogleAuth } from "../oauth/googleAuth.js";
import { GOOGLE_ANDROID_REDIRECT_URI } from "../oauth/googleClients.js";
import { createRedirectReceiver } from "../oauth/redirectReceiver.js";
import { createChunkedSecrets } from "../oauth/secureChunks.js";
import { createTokenStore } from "../oauth/tokenStore.js";
import { noOriginFetch } from "../onedrive/http.js";
import { createDriveClient } from "./driveClient.js";
import { createDriveProvider } from "./driveProvider.js";

const SESSION_KEY = "googledrive_session";
const PENDING_KEY = "googledrive_pending";
// What this device follows for the folder: "encrypted" or "plain". Not a secret.
const MODE_KEY = "googledrive_mode";

// Smaller thresholds on Android to keep @tauri-apps/plugin-http's JSON IPC marshalling
// (~12x body size) well below WebView OOM/ANR limits. A chunk is a multiple of 256 KiB.
export const ANDROID_CHUNK_SIZE = 1024 * 1024;
export const ANDROID_UPLOAD_CHUNK_BYTES = 4 * 262_144; // 1 MiB

/**
 * @param {object} deps
 * @param {(url: string, init?: object) => Promise<Response>} deps.fetchImpl  the Tauri HTTP plugin's fetch
 * @param {{ get, save, remove }} deps.keystore  the OS keystore
 * @param {{ getItem, setItem, removeItem }} deps.storage  small non-secret settings (localStorage)
 * @param {(o: {platform: string}) => Promise<{redirectUri: string, wait: Function, cancel?: Function}>} deps.createReceiver
 * @param {(url: string) => Promise<void>} deps.openBrowser
 * @param {"desktop"|"android"} [deps.platform]
 * @param {{ clientId: string, clientSecret?: string }} [deps.client]  replaces the built-in client of the platform (tests)
 * @param {number} [deps.iterations]  PBKDF2 rounds for a new passphrase
 * @param {number} [deps.retryDelayMs]
 * @param {() => number} [deps.now]
 */
export function createGoogleDriveService({
  fetchImpl,
  keystore,
  storage,
  createReceiver,
  openBrowser,
  platform = "desktop",
  client = null,
  iterations,
  retryDelayMs,
  now = Date.now,
}) {
  const http = noOriginFetch(fetchImpl);
  const secrets = createChunkedSecrets(keystore);

  function readJson(key) {
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  const pendingStore = {
    get: async () => readJson(PENDING_KEY),
    set: async (value) => storage.setItem(PENDING_KEY, JSON.stringify(value)),
    clear: async () => storage.removeItem(PENDING_KEY),
  };

  const auth = () =>
    createGoogleAuth({ http, store: tokenStore, platform, client, pendingStore, now });
  const tokenStore = createTokenStore({
    storageKey: SESSION_KEY,
    secrets,
    refreshTokens: (refreshToken) => auth().refreshTokens(refreshToken),
    now,
  });
  const rawProvider = createDriveProvider({
    http,
    tokenStore,
    retryDelayMs,
    now,
    ...(platform === "android"
      ? { chunkSize: ANDROID_CHUNK_SIZE, uploadChunkBytes: ANDROID_UPLOAD_CHUNK_BYTES }
      : {}),
  });

  const accountDrive = createDriveClient({ http, tokenStore, retryDelayMs, maxRetries: 0, now });

  /**
   * Ask Google whether the sign-in still works. A cached access token proves nothing: the
   * server may have revoked it. A 401 renews the token once, and if the refresh token is no
   * good either, that surfaces as "sign in again".
   */
  async function checkSignIn() {
    const response = await accountDrive.send(
      "GET",
      "https://www.googleapis.com/drive/v3/about?fields=user",
    );
    if (!response.ok) throw await accountDrive.failure(response, "Google");
    return null;
  }

  return createCloudService({
    providerId: "googledrive",
    displayName: "Google Drive",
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

export function getGoogleDriveService() {
  if (!instance) {
    instance = createGoogleDriveService({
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
          androidRedirectUri: GOOGLE_ANDROID_REDIRECT_URI,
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
 * Android may kill the app while the browser is open for the sign-in; the redirect then
 * starts it again. Call at startup when a Google sign-in was pending: if a link of that kind
 * started the app, the pending sign-in is finished.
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
  service = getGoogleDriveService,
} = {}) {
  if (!onAndroid) return null;
  try {
    const link = ((await getLinks()) ?? []).find((u) => u.startsWith(GOOGLE_ANDROID_REDIRECT_URI));
    return link ? await service().resumeSignIn(link) : null;
  } catch (error) {
    console.warn("[Google Drive] Could not resume the sign-in:", error?.message ?? error);
    return null;
  }
}
