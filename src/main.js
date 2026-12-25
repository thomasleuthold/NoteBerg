/**
 * NoteBerg - Main Application Entry Point
 */

// Import styles
import "./styles/main.css";
// Tauri/Android only: set html/body height and overflow — NC manages these itself
if (import.meta.env.VITE_PLATFORM !== "nextcloud") {
  await import("./styles/layout-root.css");
  await import("./styles/fonts.css");
}
import "./styles/themes/light.css";
import "./styles/themes/dark.css";
import "./styles/layout.css";
import "./styles/components.css";
import "./styles/notebookEditor.css";
import "./styles/nbLoader.css";
if (import.meta.env.VITE_PLATFORM !== "nextcloud") {
  await import("./styles/themes/tva.css");
}

import { initModals } from "./components/modals.js";
import { initNoteCanvasComponent } from "./components/NoteCanvas/index.js";
import { initOverview } from "./components/overviewMode.js";
import { initI18n } from "./i18n/index.js";
import { initializeApp } from "./modules/appInit.js";
import { initBreadcrumb } from "./modules/breadcrumb.js";
import { migrateCardSizeFromSettings } from "./modules/displayPrefs.js";
import { initFooter } from "./modules/footer.js";
import { initRouter, navigateTo } from "./modules/router.js";
import { initSafeArea } from "./modules/safeArea.js";
import { getSetting, initStorage } from "./modules/storage.js";
import {
  nativeDiskFree,
  requestPersistentStorage,
} from "./modules/storage_health/storageHealth.js";
import { initTheme } from "./modules/theme.js";
import { getIcon } from "./utils/icons.js";
import { initLogger } from "./utils/logger.js";
import { preventPagePinchZoom } from "./utils/pageZoomGuard.js";

const IS_NEXTCLOUD = import.meta.env.VITE_PLATFORM === "nextcloud";

// Platforms where the Rust MCP server (src-tauri/src/mcp.rs) is compiled in —
// must be kept in lockstep with the #[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
// gates on mcp::start / mcp::mcp_respond in lib.rs. Widen both together, not just one.
// Excludes plain browser sessions, Android (whose userAgent also contains "Linux"), and iOS.
function isMcpSupportedPlatform() {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (window.__TAURI_INTERNALS__ === undefined && window.__TAURI__ === undefined) return false;
  const ua = navigator.userAgent;
  return !/android|iphone|ipad|ipod/i.test(ua) && /windows|linux|mac/i.test(ua);
}

function isAndroidPlatform() {
  return typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
}

/** The cloud provider whose sign-in was started and not finished (the browser is open, or the app was killed), or null. */
function pendingCloudSignIn() {
  try {
    for (const id of ["onedrive", "googledrive"]) {
      if (localStorage.getItem(`${id}_pending`)) return id;
    }
  } catch {
    // no storage: nothing pending
  }
  return null;
}

// Application state
const app = {
  initialized: false,
  currentNote: null,
};

/**
 * Lazily-loaded settingsDialog module exports. Cached on first open so the
 * popstate handler can check dialog state synchronously (see setupEventListeners).
 */
let settingsDialogApi = null;

/**
 * Initialize the application
 */
async function init() {
  const appStartTime = performance.now();

  console.log("NoteBerg initializing...");

  // Initialize storage FIRST (required for logger to load saved level)
  const storageStart = performance.now();
  await initStorage();
  console.log(`Storage initialized in ${Math.round(performance.now() - storageStart)}ms`);

  // Initialize logger (loads saved log level from storage)
  const loggerStart = performance.now();
  await initLogger();
  console.log(`Logger initialized in ${Math.round(performance.now() - loggerStart)}ms`);

  // Native builds check AI endpoints client-side (endpointValidation.js): plain
  // http to a non-loopback host is refused unless the user opted in. Load the
  // stored choice before anything can make a request, so a recognition run in
  // the first seconds of a session sees the session's real policy. The
  // Nextcloud build needs no such setting — there the administrator's endpoint
  // allowlist is the authority and the client defers to it by default.
  if (!IS_NEXTCLOUD) {
    const { setAllowInsecureHttp, ALLOW_INSECURE_HTTP_SETTING } = await import(
      "./modules/recognition/endpointValidation.js"
    );
    setAllowInsecureHttp((await getSetting(ALLOW_INSECURE_HTTP_SETTING)) === true);
  }

  // Card size moved from the settings store to localStorage (it must persist on
  // the NC build too, where setSetting is in-memory only). Carry the existing
  // native value over once, before the overview first reads it.
  await migrateCardSizeFromSettings(getSetting);

  // Initialize i18n (loads saved language preference from storage)
  const i18nStart = performance.now();
  await initI18n();
  console.log(`i18n initialized in ${Math.round(performance.now() - i18nStart)}ms`);

  // Initialize theme system (before master password modal for proper styling)
  const themeStart = performance.now();
  await initTheme();
  console.log(`Theme initialized in ${Math.round(performance.now() - themeStart)}ms`);

  // Android-only safe-area inset fallback (no-op elsewhere) — see safeArea.js
  initSafeArea();

  // MASTER PASSWORD: Initialize and unlock app (Tauri only)
  if (!IS_NEXTCLOUD) {
    try {
      const appInitStart = performance.now();
      await initializeApp();
      console.log(`App initialization took ${Math.round(performance.now() - appInitStart)}ms`);
    } catch (error) {
      console.error("Failed to initialize master password system:", error);
      document.body.innerHTML = `
        <div style="display: flex; align-items: center; justify-content: center; height: 100vh; padding: 20px;">
          <div style="text-align: center; max-width: 500px;">
            <h1 style="color: #dc2626; margin-bottom: 16px;">Initialization Error</h1>
            <p style="color: #6b7280; margin-bottom: 24px;">
              Failed to initialize the encryption system. Please refresh the page and try again.
            </p>
            <p style="font-family: monospace; font-size: 12px; color: #9ca3af; background: #f3f4f6; padding: 12px; border-radius: 8px;">
              ${error.message}
            </p>
            <button onclick="location.reload()" style="margin-top: 24px; padding: 12px 24px; background: #3b82f6; color: white; border: none; border-radius: 8px; cursor: pointer; font-size: 14px; font-weight: 500;">
              Reload App
            </button>
          </div>
        </div>
      `;
      return;
    }

    // Migrate credentials from localStorage to secure storage (one-time migration)
    const migrateStart = performance.now();
    const { migrateCredentials } = await import("./modules/nextcloudSync.js");
    await migrateCredentials();
    console.log(`Credential migration took ${Math.round(performance.now() - migrateStart)}ms`);

    // Which sync service this device uses (Nextcloud, OneDrive or Google Drive): applied before
    // anything syncs. On Android a sign-in that the redirect interrupted (the system
    // may kill the app while the browser is open) is finished here, without waiting.
    const { initSyncProvider } = await import("./modules/sync_providers/syncProviderSetting.js");
    await initSyncProvider();
    const pendingSignIn = isAndroidPlatform() ? pendingCloudSignIn() : null;
    if (pendingSignIn) {
      (pendingSignIn === "googledrive"
        ? import("./modules/sync_providers/googledrive/googleDriveService.js")
        : import("./modules/sync_providers/onedrive/onedriveService.js")
      )
        .then(({ resumeSignInOnStart }) => resumeSignInOnStart())
        .then((account) => {
          if (account) window.dispatchEvent(new CustomEvent("nextcloud-auth-changed"));
        })
        .catch((error) => console.warn(`[${pendingSignIn}] Resuming the sign-in failed:`, error));
    }

    // MCP bridge: only where the Rust side actually exists (see isMcpSupportedPlatform
    // above and documentation/mcp_design.md). This whole branch is already
    // unreachable in the Nextcloud build (IS_NEXTCLOUD guard above); this check
    // additionally excludes Android, iOS, and any future desktop OS before its
    // Rust cfg gate is actually added.
    if (isMcpSupportedPlatform()) {
      const { initMcpBridge, syncMcpConfigToRust } = await import("./modules/mcpBridge.js");
      initMcpBridge();
      // Awaited (not fire-and-forget): Rust always boots disabled/tokenless,
      // so until this completes the server doesn't reflect a user's
      // persisted "enabled" setting yet. See syncMcpConfigToRust's doc
      // comment for why this is awaited-with-one-retry rather than a
      // silent background push.
      try {
        await syncMcpConfigToRust();
      } catch (error) {
        console.error(
          "[MCP Bridge] Could not sync MCP config to Rust after retry — MCP will stay disabled this session:",
          error,
        );
      }
    }
  }

  // Initialize router
  const componentsStart = performance.now();
  initRouter();

  // Initialize components.
  // Settings needs no init step any more: the dialog imports and renders the
  // panel on demand (see settingsDialog.js), rather than a router mode listener
  // registered up front. That also keeps settingsMode.js out of the startup path.
  if (!IS_NEXTCLOUD) {
    const { initAutoSync } = await import("./modules/autoSync.js");
    initAutoSync();
  }
  initOverview();
  initModals();
  initNoteCanvasComponent();
  initBreadcrumb();
  initFooter();

  // Storage health (native only: the NC build keeps notes on the server, and in
  // Firefox persist() would prompt). Ask the engine not to evict our data under
  // disk pressure, and show the warning strip for failed writes / low space.
  // Not awaited: neither may delay startup.
  if (!IS_NEXTCLOUD) {
    requestPersistentStorage();
    import("./components/storageWarning.js")
      .then(({ initStorageWarning }) => initStorageWarning({ diskFree: nativeDiskFree }))
      .catch((err) => console.warn("Storage warning init failed:", err));
  }

  // Bring what is stored in line with the encryption setting (files stored before
  // they were encrypted, an interrupted switch), then read the text of PDFs ahead of
  // the first search. Background work, one after the other: both hold whole PDFs.
  if (!IS_NEXTCLOUD) {
    import("./modules/localEncryption.js")
      .then(({ applyLocalEncryption }) => applyLocalEncryption())
      .catch((err) => console.warn("Converting stored data failed:", err))
      .then(() => import("./modules/search/pdfTextIndexer.js"))
      .then(({ startPdfTextIndexer }) => startPdfTextIndexer())
      .catch((err) => console.warn("PDF text indexer init failed:", err));
  }

  // Google Play rating (Android, Play installs only): learns the install source
  // for the About button and counts days of use for the occasional request.
  // Not awaited: must not delay startup.
  if (!IS_NEXTCLOUD) {
    import("./modules/appRating.js")
      .then(({ initAppRating }) => initAppRating())
      .catch((err) => console.warn("App rating init failed:", err));
  }

  // Pick up recognition jobs left unfinished by a previous session, and keep
  // watching for the app returning to the foreground. Deliberately not awaited:
  // resuming is background work and must not delay startup. Lazy so the module
  // (and its backends) load only where recognition is actually used.
  import("./modules/recognition/recognitionQueue.js")
    .then(({ initRecognitionQueue }) => initRecognitionQueue())
    .catch((err) => console.warn("Recognition queue init failed:", err));

  console.log(`Components initialized in ${Math.round(performance.now() - componentsStart)}ms`);

  // Set up event listeners
  setupEventListeners();

  // Navigate to overview by default
  const navStart = performance.now();
  navigateTo("overview");
  console.log(`Navigation to overview took ${Math.round(performance.now() - navStart)}ms`);

  // Mark as initialized
  app.initialized = true;
  const totalTime = Math.round(performance.now() - appStartTime);
  console.log(`NoteBerg ready! Total startup time: ${totalTime}ms`);
}

/**
 * Set up global event listeners
 */
function setupEventListeners() {
  // Overview button
  const overviewBtn = document.getElementById("nav-overview");
  if (overviewBtn) {
    overviewBtn.addEventListener("click", () => {
      navigateTo("overview");
    });
  }

  // Settings button. Opens a dialog rather than navigating: a mode change would
  // replace #main-content and tear down an open note (see settingsDialog.js).
  const settingsBtn = document.getElementById("nav-settings");
  if (settingsBtn) {
    settingsBtn.innerHTML = getIcon("settings", 24);
    settingsBtn.addEventListener("click", async () => {
      // Cached so the popstate handler below can query dialog state
      // synchronously; the module still stays out of the initial bundle.
      settingsDialogApi = await import("./components/settingsDialog.js");
      await settingsDialogApi.openSettingsDialog();
    });
  }

  // Android hardware Back closes the settings dialog before it unwinds app
  // navigation, matching the platform convention that Back dismisses whatever
  // is on top.
  //
  // Capture phase AND synchronous: stopImmediatePropagation only suppresses the
  // router's popstate handler if it runs before that handler does. An async
  // listener would resolve its dynamic import a microtask too late, by which
  // point the router has already navigated. settingsDialog is therefore
  // imported eagerly here (it is already loaded whenever the dialog is open).
  window.addEventListener(
    "popstate",
    (event) => {
      if (!settingsDialogApi?.isSettingsDialogOpen()) return;

      event.stopImmediatePropagation();
      settingsDialogApi.closeSettingsDialog();
      // Re-push the entry the Back press consumed, so the view underneath stays
      // where it was rather than having been silently popped.
      history.pushState(history.state, "");
    },
    true,
  );

  // Prevent global browser zoom (Ctrl+Wheel and Pinch-to-Zoom on trackpad)
  window.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
      }
    },
    { passive: false },
  );

  // Prevent global keyboard zoom (Ctrl + / -)
  window.addEventListener("keydown", (e) => {
    if (
      (e.ctrlKey || e.metaKey) &&
      (e.key === "+" || e.key === "-" || e.key === "=" || e.key === "_")
    ) {
      e.preventDefault();
    }
  });

  // Prevent global gesture zooming (Safari/iOS)
  window.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
  window.addEventListener("gesturechange", (e) => e.preventDefault(), { passive: false });

  // Prevent pinch-to-zoom on touch devices (Android/Chrome), except inside the
  // note canvas, which handles its own pinch (see pageZoomGuard.js)
  window.addEventListener("touchmove", preventPagePinchZoom, { passive: false });

  // Prevent context menu in production builds (allow in dev for debugging).
  // In the NC build, #app is embedded in the larger Nextcloud page — only
  // suppress it inside our own app area so the rest of NC keeps its native
  // browser context menu (e.g. right-click "open in new tab" on other apps).
  if (import.meta.env.PROD) {
    window.addEventListener("contextmenu", (e) => {
      if (IS_NEXTCLOUD && !e.target.closest("#app")) return;
      e.preventDefault();
    });
  }
}

// Initialize app when DOM is ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

// Export for debugging
window.__noteberg = app;
