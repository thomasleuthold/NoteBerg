/**
 * What a running sync has done so far, for the footer bar and the settings text.
 *
 * The sync works in phases whose size is known as soon as the phase starts: the
 * items to download (after the server was looked at), the items to upload, the
 * downloaded items to save locally. Each phase adds its items to the whole, so
 * the overall share is "done out of everything planned so far": exact within a
 * phase, an honest estimate across them (it can drop when a later phase turns out
 * to have work). The server listing has no size and shows no percentage.
 *
 * Counted in notes and notebooks, not bytes: a note with a huge PDF is one step.
 *
 * Nothing here is active unless `beginSyncProgress` was called, so the engine can
 * report from any path (tests, the open note's own sync) without a UI around it.
 */

/** How often listeners hear of a plain tick; phase changes and the end are always told. */
const MIN_TELL_INTERVAL_MS = 250;

/** @typedef {"listing"|"downloading"|"checking"|"comparing"|"uploading"|"saving"} SyncPhase */

let active = false;
/** @type {SyncPhase} */
let phase = "listing";
let phaseDone = 0;
let phaseTotal = 0;
let allDone = 0;
let allTotal = 0;
let lastTold = 0;
// How long each phase took (ms), to tell where a slow sync spends its time
let phaseStartedAt = 0;
/** @type {Record<string, number>} */
let timings = {};
/** @type {Set<(progress: object) => void>} */
const listeners = new Set();

/** @returns {{active: false} | {active: true, phase: SyncPhase, done: number, total: number, percent: number|null}} */
export function getSyncProgress() {
  if (!active) return { active: false };
  return {
    active: true,
    phase,
    done: phaseDone,
    total: phaseTotal,
    percent: allTotal > 0 ? Math.round((allDone / allTotal) * 100) : null,
  };
}

function tell() {
  lastTold = Date.now();
  const snapshot = getSyncProgress();
  for (const listener of [...listeners]) {
    try {
      listener(snapshot);
    } catch (error) {
      console.error("[Sync] Progress listener failed:", error);
    }
  }
}

/**
 * @param {(progress: ReturnType<typeof getSyncProgress>) => void} listener
 * @returns {() => void} removes the listener
 */
export function onSyncProgress(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** A sync starts: back to zero, looking at the server. */
export function beginSyncProgress() {
  active = true;
  timings = {};
  phaseStartedAt = Date.now();
  phase = "listing";
  phaseDone = 0;
  phaseTotal = 0;
  allDone = 0;
  allTotal = 0;
  tell();
}

/** The sync is over, however it went. */
export function endSyncProgress() {
  if (!active) return;
  closeTiming();
  const line = Object.entries(timings)
    .map(([name, ms]) => `${name} ${ms} ms`)
    .join(", ");
  if (line) console.log(`[Sync] Time per step: ${line}`);
  active = false;
  tell();
}

/**
 * A new phase with a known number of items. The ones of the phase before that were
 * not needed are booked as done first.
 * @param {SyncPhase} name
 * @param {number} total
 */
export function startSyncPhase(name, total) {
  if (!active) return;
  settle();
  // Nothing to do in it: the label stays where it is instead of showing an empty step
  if (total <= 0 && name !== "listing") return;
  closeTiming();
  phase = name;
  phaseDone = 0;
  phaseTotal = Math.max(0, total);
  allTotal += phaseTotal;
  tell();
}

/** One item of the current phase is done. */
export function tickSyncProgress() {
  if (!active || phaseDone >= phaseTotal) return;
  phaseDone++;
  allDone++;
  if (Date.now() - lastTold >= MIN_TELL_INTERVAL_MS) tell();
}

/** The current phase is over: items skipped, failed or deleted count as done. */
export function finishSyncPhase() {
  if (!active) return;
  settle();
  tell();
}

/** Books the time since the phase began to it, and starts the clock for the next. */
function closeTiming() {
  const now = Date.now();
  timings[phase] = (timings[phase] ?? 0) + (now - phaseStartedAt);
  phaseStartedAt = now;
}

function settle() {
  allDone += phaseTotal - phaseDone;
  phaseDone = phaseTotal;
}

/**
 * The line for the settings screen.
 * @param {ReturnType<typeof getSyncProgress>} progress
 * @param {(key: string, params?: object) => string} t
 * @returns {string} empty when no sync runs
 */
export function describeSyncProgress(progress, t) {
  if (!progress.active) return "";
  if (progress.phase === "listing" || progress.total === 0 || progress.percent === null) {
    return t("syncProgress.listing");
  }
  return t(`syncProgress.${progress.phase}`, {
    done: progress.done,
    total: progress.total,
    percent: progress.percent,
  });
}
