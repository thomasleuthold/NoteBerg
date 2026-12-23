/**
 * Nextcloud account: login (Login Flow v2), the app password in the keystore,
 * the WebDAV user ID, and the connection test.
 *
 * Moved out of nextcloudSync.js so that the Nextcloud provider can use it
 * without importing the sync engine. nextcloudSync.js re-exports the public
 * functions, so existing callers are unchanged.
 */

import { fetch as _fetch } from "@tauri-apps/plugin-http";
import { openUrl } from "@tauri-apps/plugin-opener";
import { APP_NAME, APP_VERSION } from "../../../config.js";
import { logger } from "../../../utils/logger.js";
import {
  getSecureCredential as _getSecureCredential,
  deleteSecureCredential,
  saveSecureCredential,
} from "../../secureStorage.js";
import { setNativeOcsTransport } from "../../sharing/nextcloudShares.js";
import { encodeDavPath } from "../../storagePaths.js";

const NEXTCLOUD_STORAGE_KEY = "nextcloud_credentials";
const LEGACY_STORAGE_KEY = "nextcloud_credentials"; // Same key used in localStorage

/**
 * Build a Basic Auth header value that is safe for non-Latin1 credentials.
 * `btoa()` throws on characters outside Latin1; this encodes via TextEncoder first.
 */
export function basicAuth(loginName, appPassword) {
  const raw = `${loginName}:${appPassword}`;
  try {
    return `Basic ${btoa(raw)}`;
  } catch (_e) {
    // Fallback: encode each code-point via percent-encoding then btoa
    const bytes = new TextEncoder().encode(raw);
    let latin1 = "";
    for (const b of bytes) latin1 += String.fromCharCode(b);
    return `Basic ${btoa(latin1)}`;
  }
}

/**
 * Migrate credentials from localStorage to secure storage
 * Called once on app startup
 */
export async function migrateCredentials() {
  try {
    const legacyCredString = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!legacyCredString) {
      return;
    }

    const existingCreds = await _getSecureCredential(NEXTCLOUD_STORAGE_KEY);
    if (existingCreds) {
      localStorage.removeItem(LEGACY_STORAGE_KEY);
      return;
    }

    await saveSecureCredential(NEXTCLOUD_STORAGE_KEY, legacyCredString);
    dropCredentialsCache();
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    console.info("[NextcloudSync] Migrated credentials to secure storage");
  } catch (error) {
    console.error("[NextcloudSync] Failed to migrate credentials:", error);
  }
}

// The credentials as last read, so the many requests of a sync (the open note's
// live sync makes about six in a row) do not each go to the keystore: on Android
// that is a native plugin call with an AES-GCM decrypt, tens of ms apiece. Held
// as the stored string and parsed per call, so a caller cannot change the cache.
// Every write in this module drops it; the lifetime only bounds a change made
// elsewhere. Never holds "nothing" or a failure.
const CREDENTIALS_CACHE_MS = 60_000;
let credentialsCache = null; // { raw: string, at: number }

/** Forget the cached credentials (a write drops them itself; tests that rewrite the keystore call this). */
export function dropCredentialsCache() {
  credentialsCache = null;
}

/**
 * Get stored Nextcloud credentials from secure storage
 */
export async function getStoredCredentials() {
  try {
    if (credentialsCache && Date.now() - credentialsCache.at < CREDENTIALS_CACHE_MS) {
      return JSON.parse(credentialsCache.raw);
    }
    const credString = await _getSecureCredential(NEXTCLOUD_STORAGE_KEY);
    if (credString) {
      const parsed = JSON.parse(credString);
      credentialsCache = { raw: credString, at: Date.now() };
      return parsed;
    }
    return null;
  } catch (error) {
    console.error("[NextcloudSync] Failed to get credentials:", error);
    return null;
  }
}

/**
 * Save Nextcloud credentials to secure storage
 */
async function saveCredentials(credentials) {
  dropCredentialsCache();
  try {
    const credString = JSON.stringify(credentials);
    await saveSecureCredential(NEXTCLOUD_STORAGE_KEY, credString);
    dropCredentialsCache(); // a read during the write may have cached the old value

    // Verify save worked
    const verifyRead = await _getSecureCredential(NEXTCLOUD_STORAGE_KEY);
    if (!verifyRead) {
      console.error("[NextcloudSync] Credential save verification failed");
    }
  } catch (error) {
    console.error("[NextcloudSync] Failed to save credentials:", error);
    throw error;
  }
}

/**
 * Clear stored credentials from secure storage
 */
export async function clearCredentials() {
  dropCredentialsCache();
  resetUserIdLookup();
  try {
    await deleteSecureCredential(NEXTCLOUD_STORAGE_KEY);
  } catch (error) {
    console.error("Failed to clear credentials:", error);
    throw error;
  } finally {
    // A read during the delete may have cached the old credentials (as in saveCredentials)
    dropCredentialsCache();
    resetUserIdLookup();
  }
}

// ─── WebDAV account root ──────────────────────────────────────────────────────
// WebDAV paths are keyed by the Nextcloud *user ID*, which is not necessarily
// the login name Login Flow v2 returns: LDAP/AD backends map accounts to UUIDs,
// and users may log in with an email address or alias. Basic auth accepts the
// login name, but /remote.php/dav/files/{loginName}/ does not exist on such
// servers and every request fails (MKCOL answers 409).
//
// The user ID is fetched from OCS at login and stored as `creds.userId`.
// Credentials saved before that field existed are backfilled lazily on first
// use. Until the lookup succeeds the login name is used — exactly the previous
// behavior, which is correct whenever login name and user ID coincide.

// After a failed lookup, keep using the login name for this long before asking
// OCS again, so a sync cycle does not double every request against a server
// whose OCS endpoint is unreachable.
const USER_ID_RETRY_MS = 5 * 60 * 1000;

let _userIdLookup = null; // { key, promise } — dedupes concurrent backfills
let _userIdFailure = null; // { key, at } — last failed backfill

function resetUserIdLookup() {
  _userIdLookup = null;
  _userIdFailure = null;
}

/**
 * Tests: forget everything this module holds in memory (the cached credentials
 * and the user-ID lookup with its retry cooldown), as a fresh start of the app
 * would. A suite that rewrites the keystore must call it, or the previous test's
 * account leaks into the next one (review 2026-12-02, tests #1–#3).
 */
export function resetNextcloudAuthForTests() {
  dropCredentialsCache();
  resetUserIdLookup();
}

/**
 * Ask Nextcloud for the internal user ID of the authenticated account.
 * @throws when the server does not answer with a usable ID
 */
async function fetchUserId(serverUrl, authHeader) {
  const response = await _fetch(`${serverUrl}/ocs/v2.php/cloud/user?format=json`, {
    method: "GET",
    headers: {
      Authorization: authHeader,
      "OCS-APIRequest": "true",
      Accept: "application/json",
    },
  });
  if (!response.ok) {
    throw new Error(`OCS user lookup failed: ${response.status} ${response.statusText}`);
  }
  const userId = (await response.json())?.ocs?.data?.id;
  if (typeof userId !== "string" || !userId) {
    throw new Error("OCS user lookup returned no user id");
  }
  return userId;
}

/**
 * Store a backfilled user ID — but only onto the same account it was looked up
 * for. A logout or re-login while the lookup was in flight must not be undone.
 */
async function persistUserId(creds, userId) {
  const current = await getStoredCredentials();
  if (
    current?.serverUrl !== creds.serverUrl ||
    current?.loginName !== creds.loginName ||
    current?.appPassword !== creds.appPassword
  ) {
    return;
  }
  await saveCredentials({ ...current, userId });
}

async function backfillUserId(creds, key) {
  try {
    const userId = await fetchUserId(
      creds.serverUrl,
      basicAuth(creds.loginName, creds.appPassword),
    );
    await persistUserId(creds, userId);
    _userIdFailure = null;
    return userId;
  } catch (error) {
    logger.warning("NextcloudSync", "User ID lookup failed — using login name for WebDAV paths", {
      message: error?.message ?? String(error),
    });
    _userIdFailure = { key, at: Date.now() };
    return creds.loginName;
  }
}

/**
 * The user ID to put into WebDAV paths for `creds`.
 */
async function resolveUserId(creds) {
  if (creds.userId) return creds.userId;

  const key = `${creds.serverUrl}\n${creds.loginName}`;
  if (_userIdFailure?.key === key && Date.now() - _userIdFailure.at < USER_ID_RETRY_MS) {
    return creds.loginName;
  }
  if (_userIdLookup?.key !== key) {
    const promise = backfillUserId(creds, key).finally(() => {
      if (_userIdLookup?.promise === promise) _userIdLookup = null;
    });
    _userIdLookup = { key, promise };
  }
  return _userIdLookup.promise;
}

/**
 * The Nextcloud user ID of the signed-in account (null when signed out).
 * Used to attribute edits (`lastModifiedBy`) and to recognise our own files.
 */
export async function getCurrentUserId() {
  const creds = await getStoredCredentials();
  return creds ? resolveUserId(creds) : null;
}

/**
 * The user ID together with whether the server confirmed it. When the lookup
 * fails, getCurrentUserId() falls back to the login name, which is often but not
 * always the user ID. That guess is good enough to address WebDAV (a wrong one
 * simply fails), but never for deciding that something belongs to another user.
 * @returns {Promise<{uid: string|null, confirmed: boolean}>}
 */
export async function getCurrentUserIdentity() {
  const uid = await getCurrentUserId();
  // A confirmed ID is stored with the credentials; the fallback never is
  const stored = (await getStoredCredentials())?.userId ?? null;
  return { uid, confirmed: Boolean(uid) && stored === uid };
}

/**
 * Everything a WebDAV request needs from the stored account: the auth header
 * and URL builders rooted at the user's DAV principal.
 * @throws when not authenticated
 */
export async function getDavAccount() {
  const creds = await getStoredCredentials();
  if (!creds) throw new Error("Not authenticated");

  const user = encodeURIComponent(await resolveUserId(creds));
  const davRoot = `${creds.serverUrl}/remote.php/dav`;
  return {
    authHeader: basicAuth(creds.loginName, creds.appPassword),
    fileUrl: (path) => `${davRoot}/files/${user}${encodeDavPath(path)}`,
    uploadUrl: (uploadId) => `${davRoot}/uploads/${user}/${uploadId}`,
  };
}

// The sharing API (OCS) authenticates like WebDAV does: the stored app password,
// through the Tauri client
setNativeOcsTransport(async () => {
  const creds = await getStoredCredentials();
  if (!creds) throw new Error("Not authenticated");
  return {
    baseUrl: creds.serverUrl,
    fetch: _fetch,
    headers: { Authorization: basicAuth(creds.loginName, creds.appPassword) },
    userId: await resolveUserId(creds),
  };
});

/**
 * Check if user is authenticated
 */
export async function isAuthenticated() {
  const creds = await getStoredCredentials();
  return !!(creds?.serverUrl && creds.loginName && creds.appPassword);
}

/**
 * Normalize a user-entered server URL: default to https:// when no scheme
 * was typed, and strip a trailing slash. Without this, a bare host like
 * "example.com" is treated as a path relative to the webview's own origin
 * (tauri.localhost) instead of an absolute URL.
 */
function normalizeServerUrl(serverUrl) {
  serverUrl = serverUrl.trim().replace(/\/$/, "");
  if (!/^https?:\/\//i.test(serverUrl)) {
    serverUrl = `https://${serverUrl}`;
  }
  return serverUrl;
}

/**
 * Test connection to Nextcloud server
 */
export async function testConnection(serverUrl) {
  serverUrl = normalizeServerUrl(serverUrl);

  try {
    const response = await _fetch(`${serverUrl}/status.php`, {
      headers: {
        "User-Agent": `${APP_NAME}/${APP_VERSION}`,
      },
    });
    if (!response.ok) {
      return { success: false, error: `Server returned HTTP ${response.status}` };
    }
    let data;
    try {
      data = await response.json();
    } catch (jsonErr) {
      console.error("[NextcloudSync] testConnection: invalid JSON from status.php", jsonErr);
      return {
        success: false,
        error: "Server did not return valid JSON — not a Nextcloud server?",
      };
    }

    if (data.installed && data.version) {
      return {
        success: true,
        version: data.version,
        versionstring: data.versionstring,
      };
    }

    return { success: false, error: "Not a valid Nextcloud server" };
  } catch (error) {
    // Capture the full error (reqwest includes the underlying cause — DNS, TLS,
    // connection refused — after the URL) in the copyable debug logs.
    logger.error("NextcloudSync", "testConnection failed", {
      url: `${serverUrl}/status.php`,
      name: error?.name,
      message: error?.message ?? String(error),
    });
    return { success: false, error: error?.message || String(error) };
  }
}

/**
 * Start Nextcloud Login Flow v2
 * Returns a promise that resolves when authentication is complete
 * Calls onLoginUrlReady callback with login URL when available
 */
export async function startLoginFlow(serverUrl, onLoginUrlReady = null) {
  serverUrl = normalizeServerUrl(serverUrl);

  try {
    // Step 1: Initialize login flow
    console.log("Initializing Login Flow v2 for:", serverUrl);

    let initResponse;
    try {
      initResponse = await _fetch(`${serverUrl}/index.php/login/v2`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "OCS-APIRequest": "true",
          "User-Agent": `${APP_NAME}/${APP_VERSION}`,
        },
        body: "",
      });
    } catch (fetchError) {
      console.error("Fetch error:", fetchError);
      throw new Error(`Network error: ${fetchError.message || "Failed to connect to server"}`);
    }

    console.log("Init response status:", initResponse.status);

    if (!initResponse.ok) {
      const errorText = await initResponse.text();
      console.error("Init response error:", errorText);
      throw new Error(
        `Failed to initialize login flow: ${initResponse.status} ${initResponse.statusText}`,
      );
    }

    // SECURITY: never log the response body or parsed data — it contains the
    // poll token, which lets anyone reading the log obtain the app password
    // while the login flow is open (~20 min).
    const responseText = await initResponse.text();

    if (!responseText || responseText.trim() === "") {
      console.error("Empty response from server");
      throw new Error("Empty response from server");
    }

    let initData;
    try {
      initData = JSON.parse(responseText);
    } catch (e) {
      console.error("Failed to parse init response as JSON:", e);
      throw new Error(`Invalid JSON response from server: ${e.message}`);
    }

    const { poll, login } = initData;

    if (!poll || !login) {
      console.error("Invalid login flow response - missing poll or login");
      throw new Error("Invalid login flow response - missing poll or login");
    }

    // Extract token from poll object
    const token = poll.token;
    const endpoint = poll.endpoint;

    if (!token || !endpoint) {
      console.error("Invalid poll response - missing token or endpoint");
      throw new Error("Invalid poll response - missing token or endpoint");
    }

    console.log("Login Flow initialized, poll endpoint:", endpoint);

    // Step 2: Provide login URL to callback (for UI display)
    if (onLoginUrlReady) {
      onLoginUrlReady(login);
    }

    // Step 3: Try to open login page in default browser
    console.log("Opening login page in browser...");
    try {
      await openUrl(login);
      console.log("Browser opened successfully");
    } catch (openError) {
      console.warn("Failed to open URL automatically:", openError);
      // If automatic opening fails, user can still use the URL field
    }

    // Step 3: Poll for credentials (browser-based, no popup to track)
    const credentials = await pollForCredentials(endpoint, token, null);

    // Step 4: Save credentials
    const savedCreds = {
      serverUrl,
      loginName: credentials.loginName,
      appPassword: credentials.appPassword,
    };

    // A failed lookup must not fail the login: without userId the first sync
    // retries it (see resolveUserId).
    resetUserIdLookup();
    try {
      savedCreds.userId = await fetchUserId(
        serverUrl,
        basicAuth(savedCreds.loginName, savedCreds.appPassword),
      );
    } catch (error) {
      logger.warning("NextcloudSync", "User ID lookup after login failed — will retry on sync", {
        message: error?.message ?? String(error),
      });
    }

    await saveCredentials(savedCreds);
    console.log("Nextcloud authentication successful");

    return savedCreds;
  } catch (error) {
    console.error("Login flow error:", error);
    throw error;
  }
}

/**
 * Poll for credentials after user completes login
 */
async function pollForCredentials(endpoint, token, popup) {
  const maxAttempts = 60; // 5 minutes (60 * 5 seconds)
  let attempts = 0;

  return new Promise((resolve, reject) => {
    console.log("Starting to poll for credentials. Please complete login in your browser...");

    const pollInterval = setInterval(async () => {
      attempts++;

      // Check if popup was closed (only if popup exists)
      if (popup?.closed) {
        clearInterval(pollInterval);
        reject(new Error("Login cancelled by user"));
        return;
      }

      // Check if max attempts reached
      if (attempts > maxAttempts) {
        clearInterval(pollInterval);
        if (popup) popup.close();
        reject(new Error("Login timeout - please try again"));
        return;
      }

      try {
        // Poll endpoint with token as URL parameter (not body!)
        const pollUrl = `${endpoint}?token=${encodeURIComponent(token)}`;
        console.log(`Polling attempt ${attempts}/${maxAttempts}...`);

        const response = await _fetch(pollUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
        });

        if (response.status === 404) {
          // Still waiting for user to complete login
          console.log("Waiting for user to complete login...");
          return;
        }

        if (!response.ok) {
          clearInterval(pollInterval);
          if (popup) popup.close();
          reject(new Error(`Polling failed: ${response.status} ${response.statusText}`));
          return;
        }

        // Success! We have credentials
        const data = await response.json();
        console.log("Login successful! Credentials received.");
        clearInterval(pollInterval);
        if (popup) popup.close();
        resolve(data);
      } catch (error) {
        // Continue polling on network errors
        console.warn("Poll attempt failed:", error.message);
      }
    }, 5000); // Poll every 5 seconds
  });
}
