/**
 * Google Play rating: the "Rate this app" button in Settings → About, and a rare,
 * polite rating request.
 *
 * The request
 * -----------
 * Shown at most three times ever, and only once the app has plainly earned it:
 * in use for a while (MIN_AGE_DAYS), on several different days on this device
 * (MIN_ACTIVE_DAYS), with real content (MIN_NOTES). It appears right after the
 * user closes a note (a finished piece of work, not an interruption), never at
 * startup or mid-edit, and never while a sync is running, after the last sync
 * failed, or with a write to storage failing.
 *
 * Three answers: "Rate now" opens the Play page and the app never asks again
 * (whether they rated cannot be known, and asking twice would be nagging);
 * "Remind me later" asks again after REMIND_AFTER_DAYS, and a third "later" ends
 * it; "Never ask again" ends it. Closing the dialog (Android's Back included)
 * counts as "later", and so does never answering it: "later" is stored when the
 * dialog opens, so an app closed or killed with it on screen has used up one of
 * the three times.
 *
 * Deliberately not the Play In-App Review sheet: Google's guidelines forbid any
 * explanation or question before it, and its quota makes it silently do nothing.
 * A plain dialog that opens the store page is honest about what happens.
 *
 * Where
 * -----
 * Android app installed from Google Play only. A side-loaded APK (GitHub release)
 * cannot be rated on Play, Windows and the Nextcloud build have no Play page.
 *
 * Everything is counted on this device in localStorage, never synced or sent
 * anywhere (same reasoning as helpGuidance.js: per device, works on every build).
 */

import { t } from "../i18n/index.js";
import { getCurrentMode } from "./router.js";

const IS_NEXTCLOUD = import.meta.env.VITE_PLATFORM === "nextcloud";
const PLAY_INSTALLER = "com.android.vending";
const STATE_KEY = "noteberg_rating";
const DAY = 24 * 60 * 60 * 1000;
/**
 * Own overlay id, not the shared #modal-overlay: every helper in modals.js
 * removes an existing #modal-overlay before showing its own, which would take
 * this dialog away without an answer.
 */
const OVERLAY_ID = "rating-request-overlay";

export const MIN_AGE_DAYS = 14;
export const MIN_ACTIVE_DAYS = 5;
export const MIN_NOTES = 10;
export const REMIND_AFTER_DAYS = 30;
export const MAX_LATER = 2; // the third "later" ends it
/** Let the overview settle after closing the note before the dialog appears. */
const SHOW_DELAY_MS = 1200;

let playInstalled = false;
let askedThisSession = false;
let initialized = false;
let pendingCheck = null;

function isAndroidApp() {
  return !IS_NEXTCLOUD && typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
}

/**
 * Whether this install can be rated on Google Play. False until initAppRating()
 * has learned the install source.
 */
export function isRatingSupported() {
  return playInstalled;
}

/** Open this app's Play Store page. */
export async function openStoreListing() {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("open_store_listing");
}

// ── State ────────────────────────────────────────────────────────────────────

function localDay(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(STATE_KEY) || "null");
    if (s && typeof s === "object") return s;
  } catch {
    // corrupt value: start over
  }
  return null;
}

function saveState(state) {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    // storage full or unavailable: worst case the request is never shown
  }
}

/** Count today as a day of use (once per calendar day). */
export function recordUse(now = Date.now()) {
  const state = loadState() || {
    firstUse: now,
    activeDays: 0,
    lastDay: null,
    status: "pending",
    nextAsk: 0,
    laterCount: 0,
  };
  const today = localDay(now);
  if (state.lastDay !== today) {
    state.lastDay = today;
    state.activeDays = (state.activeDays || 0) + 1;
  }
  saveState(state);
  return state;
}

// ── Decision ─────────────────────────────────────────────────────────────────

/**
 * Pure eligibility check.
 * @param {object|null} state - stored state
 * @param {{notes: Array<{created?: number}>, syncing?: boolean, syncFailed?: boolean, writeProblem?: boolean}} signals
 * @param {number} now
 */
export function shouldAsk(state, signals, now) {
  if (!state || state.status !== "pending") return false;
  if (now < (state.nextAsk || 0)) return false;
  // While a sync runs (closing an edited note starts one), its outcome is unknown
  // and the last result is that of the sync before it.
  if (signals.syncing || signals.syncFailed || signals.writeProblem) return false;

  const notes = signals.notes || [];
  if (notes.length < MIN_NOTES) return false;

  // Days of use count on this device only, never derived from the notes: a new
  // install that syncs an old account has old notes within its first minute.
  if ((state.activeDays || 0) < MIN_ACTIVE_DAYS) return false;

  // Someone who used the app long before this version shipped should not wait
  // another two weeks: the oldest note counts as the start too.
  const oldestNote = notes.reduce(
    (min, n) => (n.created && n.created < min ? n.created : min),
    now,
  );
  const since = Math.min(state.firstUse || now, oldestNote);
  return now - since >= MIN_AGE_DAYS * DAY;
}

/**
 * Record the user's answer.
 * @param {"rate"|"later"|"never"} answer
 */
export function applyAnswer(answer, now = Date.now()) {
  const state = loadState() || recordUse(now);
  if (answer === "rate") {
    state.status = "rated";
  } else if (answer === "never") {
    state.status = "never";
  } else {
    state.laterCount = (state.laterCount || 0) + 1;
    if (state.laterCount > MAX_LATER) state.status = "never";
    else state.nextAsk = now + REMIND_AFTER_DAYS * DAY;
  }
  saveState(state);
  return state;
}

// ── Dialog ───────────────────────────────────────────────────────────────────

/**
 * @returns {Promise<"rate"|"later"|"never">}
 */
export function showRatingRequestDialog() {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    document.body.insertAdjacentHTML(
      "beforeend",
      `
      <div id="${OVERLAY_ID}" class="modal-overlay">
        <div class="modal-dialog rating-request" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="rating-request-title">
          <div class="modal-header">
            <h3 class="modal-title" id="rating-request-title">${t("rating.title")}</h3>
            <button class="modal-close" aria-label="${t("modals.close")}">&times;</button>
          </div>
          <div class="modal-body">
            <div class="confirm-message">${t("rating.message")}</div>
          </div>
          <div class="modal-footer rating-request-actions">
            <button class="btn-primary" data-answer="rate">${t("rating.rateNow")}</button>
            <button class="btn-secondary" data-answer="later">${t("rating.later")}</button>
            <button class="btn-secondary" data-answer="never">${t("rating.never")}</button>
          </div>
        </div>
      </div>`,
    );

    const overlay = document.getElementById(OVERLAY_ID);
    const close = (answer) => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onBack, true);
      overlay.classList.add("modal-closing");
      if (previousFocus?.isConnected) previousFocus.focus();
      setTimeout(() => {
        overlay.remove();
        resolve(answer);
      }, 200);
    };
    const onKey = (e) => {
      // A dialog from modals.js opened on top: Escape is for that one
      if (document.getElementById("modal-overlay")) return;
      if (e.key === "Escape") close("later");
    };
    document.addEventListener("keydown", onKey);
    // Android's Back arrives as popstate, not as Escape. Close the dialog and
    // keep the view behind it: capture phase, so that the router does not
    // navigate, then re-push the entry Back consumed (as main.js does for the
    // settings dialog).
    const onBack = (e) => {
      e.stopImmediatePropagation();
      close("later");
      history.pushState(history.state, "");
    };
    window.addEventListener("popstate", onBack, true);
    // The dialog itself, not a button: a stray Enter must not answer it
    overlay.querySelector(".rating-request").focus();

    overlay.querySelectorAll("[data-answer]").forEach((btn) => {
      btn.addEventListener("click", () => close(btn.dataset.answer));
    });
    overlay.querySelector(".modal-close").addEventListener("click", () => close("later"));
    let downOnOverlay = false;
    overlay.addEventListener("mousedown", (e) => {
      downOnOverlay = e.target === overlay;
    });
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay && downOnOverlay) close("later");
    });
  });
}

// ── Wiring ───────────────────────────────────────────────────────────────────

async function gatherSignals() {
  const [{ getAllNotes }, { getIsSyncing, getLastSyncResult }, { getWriteProblem }] =
    await Promise.all([
      import("./storage.js"),
      import("./sync.js"),
      import("./storage_health/storageHealth.js"),
    ]);
  return {
    notes: await getAllNotes(),
    syncing: getIsSyncing(),
    syncFailed: getLastSyncResult()?.success === false,
    writeProblem: getWriteProblem() !== null,
  };
}

/**
 * Called after a note was closed. Shows the request if everything lines up.
 * @param {object} [deps] - overridable for tests
 */
export async function maybeAskForRating(deps = {}) {
  const now = deps.now ?? Date.now();
  if (!playInstalled || askedThisSession) return false;
  const state = loadState();
  if (!state || state.status !== "pending" || now < (state.nextAsk || 0)) return false;

  const signals = await (deps.gatherSignals ?? gatherSignals)();
  if (askedThisSession || !shouldAsk(state, signals, now)) return false;
  // Never over a note opened meanwhile, on top of another dialog (settings has
  // its own overlay id, so by class), or when the user has left the app.
  if (getCurrentMode() !== "overview") return false;
  if (document.querySelector(".modal-overlay, .help-overlay")) return false;
  if (document.visibilityState === "hidden") return false;

  askedThisSession = true;
  // Stored before the answer is known, see "The request" above
  applyAnswer("later", now);
  const answer = await (deps.showDialog ?? showRatingRequestDialog)();
  if (answer !== "later") applyAnswer(answer);
  if (answer === "rate") {
    try {
      await (deps.openStoreListing ?? openStoreListing)();
    } catch (error) {
      console.error("Failed to open store listing:", error);
    }
  }
  return true;
}

function onNavigate(event) {
  // Any further navigation means the user is busy: drop the waiting check
  clearTimeout(pendingCheck);
  const { mode, previousMode } = event.detail || {};
  if (previousMode !== "notebook" || mode !== "overview") return;
  pendingCheck = setTimeout(() => {
    maybeAskForRating().catch((err) => console.warn("Rating request check failed:", err));
  }, SHOW_DELAY_MS);
}

/**
 * Learn the install source and start counting. Android app only; safe to call
 * once at startup, does nothing elsewhere.
 * @param {{getInstallSource?: () => Promise<{installer: string|null}>}} [deps]
 */
export async function initAppRating(deps = {}) {
  if (initialized || !isAndroidApp()) return;
  initialized = true;
  let installer = null;
  try {
    const getInstallSource =
      deps.getInstallSource ??
      (async () => (await import("@tauri-apps/api/core")).invoke("get_install_source"));
    installer = (await getInstallSource())?.installer ?? null;
  } catch (error) {
    console.warn("Could not read install source:", error);
  }
  playInstalled = installer === PLAY_INSTALLER;
  if (!playInstalled) return;

  recordUse();
  // Android keeps the app alive in the background for days: count a return to
  // the foreground as use too, not only a cold start.
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("navigate", onNavigate);
}

function onVisible() {
  if (document.visibilityState === "visible") recordUse();
}

/** Test helper: forget the module state. */
export function _resetForTests() {
  playInstalled = false;
  askedThisSession = false;
  initialized = false;
  clearTimeout(pendingCheck);
  if (typeof window !== "undefined") window.removeEventListener("navigate", onNavigate);
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
}
