/**
 * src/modules/appRating.test.js
 *
 * Google Play rating: the About button and the occasional rating request exist
 * only for an Android app installed from Google Play (a side-loaded GitHub APK
 * cannot be rated there). The request is rare, polite and ends for good once the
 * user rated, said never, or said "later" too often.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args) => invoke(...args) }));
vi.mock("../i18n/index.js", () => ({ t: (k) => k }));

// What the real gatherSignals() reads
const env = { notes: [], syncing: false, lastSync: null, writeProblem: null };
vi.mock("./storage.js", () => ({ getAllNotes: async () => env.notes }));
vi.mock("./sync.js", () => ({
  getIsSyncing: () => env.syncing,
  getLastSyncResult: () => env.lastSync,
}));
vi.mock("./storage_health/storageHealth.js", () => ({ getWriteProblem: () => env.writeProblem }));

import {
  _resetForTests,
  applyAnswer,
  initAppRating,
  isRatingSupported,
  loadState,
  MAX_LATER,
  MIN_ACTIVE_DAYS,
  MIN_AGE_DAYS,
  MIN_NOTES,
  maybeAskForRating,
  openStoreListing,
  REMIND_AFTER_DAYS,
  recordUse,
  shouldAsk,
  showRatingRequestDialog,
} from "./appRating.js";
import { navigateTo } from "./router.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 20, 12).getTime();
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

function setUserAgent(ua) {
  Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
}

/** Notes created on `days` distinct days, the oldest `ageDays` ago. */
function notes(count = MIN_NOTES, ageDays = MIN_AGE_DAYS + 1) {
  return Array.from({ length: count }, (_, i) => ({ created: NOW - (ageDays - i) * DAY }));
}

function pending(overrides = {}) {
  return {
    firstUse: NOW - (MIN_AGE_DAYS + 1) * DAY,
    activeDays: MIN_ACTIVE_DAYS,
    lastDay: null,
    status: "pending",
    nextAsk: 0,
    laterCount: 0,
    ...overrides,
  };
}

function store(state) {
  localStorage.setItem("noteberg_rating", JSON.stringify(state));
}

beforeEach(() => {
  invoke.mockReset();
  localStorage.clear();
  _resetForTests();
  document.body.innerHTML = "";
  navigateTo("overview");
  Object.assign(env, { notes: [], syncing: false, lastSync: null, writeProblem: null });
});

afterEach(() => {
  setUserAgent(ANDROID);
});

describe("isRatingSupported", () => {
  it("is true for an Android app installed from Google Play", async () => {
    setUserAgent(ANDROID);
    await initAppRating({ getInstallSource: async () => ({ installer: "com.android.vending" }) });
    expect(isRatingSupported()).toBe(true);
  });

  it("is false for a side-loaded APK", async () => {
    setUserAgent(ANDROID);
    await initAppRating({ getInstallSource: async () => ({ installer: null }) });
    expect(isRatingSupported()).toBe(false);
    expect(loadState()).toBeNull(); // nothing is counted either
  });

  it("is false when the install source cannot be read", async () => {
    setUserAgent(ANDROID);
    await initAppRating({
      getInstallSource: async () => {
        throw new Error("boom");
      },
    });
    expect(isRatingSupported()).toBe(false);
  });

  it("is false on Windows, without asking the native side", async () => {
    setUserAgent(WINDOWS);
    const getInstallSource = vi.fn();
    await initAppRating({ getInstallSource });
    expect(getInstallSource).not.toHaveBeenCalled();
    expect(isRatingSupported()).toBe(false);
  });

  it("reads the install source through the native command by default", async () => {
    setUserAgent(ANDROID);
    invoke.mockResolvedValue({ installer: "com.android.vending" });
    await initAppRating();
    expect(invoke).toHaveBeenCalledWith("get_install_source");
    expect(isRatingSupported()).toBe(true);
  });
});

describe("openStoreListing", () => {
  it("asks the native plugin to open the store page", async () => {
    invoke.mockResolvedValue(undefined);
    await openStoreListing();
    expect(invoke).toHaveBeenCalledWith("open_store_listing");
  });
});

describe("recordUse", () => {
  it("counts each calendar day once", () => {
    recordUse(NOW);
    recordUse(NOW + 1000);
    expect(loadState().activeDays).toBe(1);
    recordUse(NOW + DAY);
    expect(loadState().activeDays).toBe(2);
    expect(loadState().firstUse).toBe(NOW);
  });
});

describe("shouldAsk", () => {
  it("asks once the app has been used a while, on several days, with real content", () => {
    expect(shouldAsk(pending(), { notes: notes() }, NOW)).toBe(true);
  });

  it("does not ask with too few notes", () => {
    expect(shouldAsk(pending(), { notes: notes(MIN_NOTES - 1) }, NOW)).toBe(false);
  });

  it("does not ask a new user", () => {
    const state = pending({ firstUse: NOW - 3 * DAY });
    expect(shouldAsk(state, { notes: notes(MIN_NOTES, 3) }, NOW)).toBe(false);
  });

  it("counts the oldest note as the start for someone who used the app before this version", () => {
    const state = pending({ firstUse: NOW - MIN_ACTIVE_DAYS * DAY });
    expect(shouldAsk(state, { notes: notes() }, NOW)).toBe(true);
  });

  it("does not ask a new install that synced an old account's notes", () => {
    const state = pending({ firstUse: NOW, activeDays: 1 });
    expect(shouldAsk(state, { notes: notes() }, NOW)).toBe(false);
    state.activeDays = MIN_ACTIVE_DAYS - 1;
    expect(shouldAsk(state, { notes: notes() }, NOW)).toBe(false);
  });

  it("does not ask during a sync, or after a failed sync or write", () => {
    expect(shouldAsk(pending(), { notes: notes(), syncing: true }, NOW)).toBe(false);
    expect(shouldAsk(pending(), { notes: notes(), syncFailed: true }, NOW)).toBe(false);
    expect(shouldAsk(pending(), { notes: notes(), writeProblem: true }, NOW)).toBe(false);
  });

  it("waits until the reminder is due", () => {
    expect(shouldAsk(pending({ nextAsk: NOW + 1 }), { notes: notes() }, NOW)).toBe(false);
  });

  it("never asks again after rating or never", () => {
    expect(shouldAsk(pending({ status: "rated" }), { notes: notes() }, NOW)).toBe(false);
    expect(shouldAsk(pending({ status: "never" }), { notes: notes() }, NOW)).toBe(false);
    expect(shouldAsk(null, { notes: notes() }, NOW)).toBe(false);
  });
});

describe("applyAnswer", () => {
  it("rate ends it", () => {
    store(pending());
    expect(applyAnswer("rate", NOW).status).toBe("rated");
  });

  it("never ends it", () => {
    store(pending());
    expect(applyAnswer("never", NOW).status).toBe("never");
  });

  it(`later asks again after ${REMIND_AFTER_DAYS} days, and the third later ends it`, () => {
    store(pending());
    for (let i = 0; i < MAX_LATER; i++) {
      const s = applyAnswer("later", NOW);
      expect(s.status).toBe("pending");
      expect(s.nextAsk).toBe(NOW + REMIND_AFTER_DAYS * DAY);
    }
    expect(applyAnswer("later", NOW).status).toBe("never");
  });
});

describe("maybeAskForRating", () => {
  async function playInstall() {
    setUserAgent(ANDROID);
    await initAppRating({ getInstallSource: async () => ({ installer: "com.android.vending" }) });
    store(pending());
  }

  const signals = async () => ({ notes: notes() });

  it("shows the request and opens the store page on Rate now", async () => {
    await playInstall();
    const showDialog = vi.fn().mockResolvedValue("rate");
    const open = vi.fn().mockResolvedValue(undefined);
    const shown = await maybeAskForRating({
      now: NOW,
      gatherSignals: signals,
      showDialog,
      openStoreListing: open,
    });
    expect(shown).toBe(true);
    expect(open).toHaveBeenCalled();
    expect(loadState().status).toBe("rated");
  });

  it("asks at most once per session", async () => {
    await playInstall();
    const showDialog = vi.fn().mockResolvedValue("later");
    await maybeAskForRating({ now: NOW, gatherSignals: signals, showDialog });
    store(pending()); // even if due again
    await maybeAskForRating({ now: NOW, gatherSignals: signals, showDialog });
    expect(showDialog).toHaveBeenCalledTimes(1);
  });

  it("does not open the store page on later or never", async () => {
    await playInstall();
    const open = vi.fn();
    await maybeAskForRating({
      now: NOW,
      gatherSignals: signals,
      showDialog: async () => "never",
      openStoreListing: open,
    });
    expect(open).not.toHaveBeenCalled();
    expect(loadState().status).toBe("never");
  });

  it("has stored a later while the dialog is open, in case it is never answered", async () => {
    await playInstall();
    let whileOpen;
    await maybeAskForRating({
      now: NOW,
      gatherSignals: signals,
      showDialog: async () => {
        whileOpen = loadState();
        return "later";
      },
    });
    expect(whileOpen.laterCount).toBe(1);
    expect(whileOpen.nextAsk).toBe(NOW + REMIND_AFTER_DAYS * DAY);
    expect(loadState().laterCount).toBe(1); // counted once, not twice
  });

  it("does not ask when a note was opened while the check ran", async () => {
    await playInstall();
    const showDialog = vi.fn();
    const slowSignals = async () => {
      navigateTo("notebook", { noteId: "b" });
      return signals();
    };
    expect(await maybeAskForRating({ now: NOW, gatherSignals: slowSignals, showDialog })).toBe(
      false,
    );
    expect(showDialog).not.toHaveBeenCalled();
  });

  it.each([
    ["a dialog", '<div id="modal-overlay" class="modal-overlay"></div>'],
    ["settings", '<div id="settings-overlay" class="modal-overlay settings-overlay"></div>'],
    ["a help tour", '<div class="help-overlay"></div>'],
  ])("never shows on top of %s", async (_name, html) => {
    await playInstall();
    document.body.innerHTML = html;
    const showDialog = vi.fn();
    expect(await maybeAskForRating({ now: NOW, gatherSignals: signals, showDialog })).toBe(false);
    expect(showDialog).not.toHaveBeenCalled();
  });

  it("does nothing for a side-loaded APK", async () => {
    setUserAgent(ANDROID);
    await initAppRating({ getInstallSource: async () => ({ installer: null }) });
    store(pending());
    const showDialog = vi.fn();
    expect(await maybeAskForRating({ now: NOW, gatherSignals: signals, showDialog })).toBe(false);
    expect(showDialog).not.toHaveBeenCalled();
  });

  describe("after the user closes a note", () => {
    const dialog = () => document.querySelector(".rating-request");

    beforeEach(async () => {
      vi.useFakeTimers({ now: NOW });
      await playInstall();
      env.notes = notes();
      navigateTo("notebook", { noteId: "a" });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("asks once the overview has settled", async () => {
      navigateTo("overview");
      await vi.advanceTimersByTimeAsync(1000);
      expect(dialog()).toBeNull();
      await vi.advanceTimersByTimeAsync(500);
      expect(dialog()).not.toBeNull();
    });

    it("does not ask when another note is opened right away", async () => {
      navigateTo("overview");
      await vi.advanceTimersByTimeAsync(500);
      navigateTo("notebook", { noteId: "b" });
      await vi.advanceTimersByTimeAsync(5000);
      expect(dialog()).toBeNull();
    });

    it("waits anew after a quick close, open, close", async () => {
      navigateTo("overview");
      await vi.advanceTimersByTimeAsync(500);
      navigateTo("notebook", { noteId: "b" });
      navigateTo("overview");
      await vi.advanceTimersByTimeAsync(1000); // the first close is 1500 ms ago
      expect(dialog()).toBeNull();
      await vi.advanceTimersByTimeAsync(500);
      expect(document.querySelectorAll(".rating-request")).toHaveLength(1);
    });

    it.each([
      ["a sync is running", { syncing: true, lastSync: { success: true } }],
      ["the last sync failed", { lastSync: { success: false } }],
      ["a write failed", { writeProblem: { kind: "quota" } }],
    ])("does not ask when %s", async (_name, problem) => {
      Object.assign(env, problem);
      navigateTo("overview");
      await vi.advanceTimersByTimeAsync(5000);
      expect(dialog()).toBeNull();
    });
  });
});

describe("showRatingRequestDialog", () => {
  it.each(["rate", "later", "never"])("resolves with %s for its button", async (answer) => {
    const result = showRatingRequestDialog();
    document.querySelector(`[data-answer="${answer}"]`).click();
    await expect(result).resolves.toBe(answer);
    expect(document.querySelector(".rating-request")).toBeNull();
  });

  it("explains why and treats closing as later", async () => {
    const result = showRatingRequestDialog();
    expect(document.querySelector(".confirm-message").textContent).toBe("rating.message");
    document.querySelector(".modal-close").click();
    await expect(result).resolves.toBe("later");
  });

  it("treats Escape as later", async () => {
    const result = showRatingRequestDialog();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await expect(result).resolves.toBe("later");
  });

  it("treats Android's Back as later and keeps the view behind it", async () => {
    const onNavigate = vi.fn();
    window.addEventListener("navigate", onNavigate);
    try {
      const pushState = vi.spyOn(history, "pushState");
      const back = () =>
        window.dispatchEvent(
          new PopStateEvent("popstate", { state: { nbMode: "notebook", nbParams: {} } }),
        );
      const result = showRatingRequestDialog();
      back();
      expect(onNavigate).not.toHaveBeenCalled();
      expect(pushState).toHaveBeenCalledTimes(1);
      await expect(result).resolves.toBe("later");
      back(); // closed: Back belongs to the router again
      expect(onNavigate).toHaveBeenCalledTimes(1);
      pushState.mockRestore();
    } finally {
      window.removeEventListener("navigate", onNavigate);
    }
  });

  it("takes focus without preselecting an answer, and gives it back", async () => {
    document.body.innerHTML = '<button id="before"></button>';
    const before = document.getElementById("before");
    before.focus();
    const result = showRatingRequestDialog();
    expect(document.activeElement).toBe(document.querySelector(".rating-request"));
    document.querySelector('[data-answer="later"]').click();
    expect(document.activeElement).toBe(before);
    await result;
  });

  it("leaves Escape to a dialog opened on top of it", async () => {
    const result = showRatingRequestDialog();
    document.body.insertAdjacentHTML("beforeend", '<div id="modal-overlay"></div>');
    const pressEscape = () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    pressEscape();
    expect(document.querySelector(".modal-closing")).toBeNull();
    document.getElementById("modal-overlay").remove();
    pressEscape();
    await expect(result).resolves.toBe("later");
  });
});
