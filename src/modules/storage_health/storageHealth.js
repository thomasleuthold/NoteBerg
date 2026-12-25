/**
 * Storage health of the native builds: whether local writes reach IndexedDB,
 * asking the engine to keep the data (persistence), and how much space is left.
 *
 * Write problems are tracked per object store. A store that failed stays
 * "failing" until a later write to that same store succeeds: a small settings
 * write that still fits must not clear the warning while note content keeps
 * failing. Listeners get a `storagehealthchange` event on `window` whenever the
 * failing set changes (the sticky warning, storageWarning.js, listens to it).
 *
 * Reports arrive from the main thread (storage.js wraps its handle with
 * observeWrites) and from the stroke worker (posted, forwarded by
 * StrokeManager). The module is import-safe in a worker (storage.js is
 * imported there): without `window` it only keeps state.
 */

export const STORAGE_HEALTH_EVENT = "storagehealthchange";

/** Below this much free space, the warning strip says so. */
export const LOW_SPACE_BYTES = 200 * 1024 * 1024;

/** store name -> {kind, message, at} */
const failing = new Map();

/**
 * @param {import("./writeObserver.js").WriteReport} report
 */
export function reportWrite(report) {
  if (!report || !Array.isArray(report.stores)) return;
  let changed = false;
  if (report.ok) {
    for (const store of report.stores) changed = failing.delete(store) || changed;
  } else {
    for (const store of report.stores) {
      if (!failing.has(store)) changed = true;
      failing.set(store, { kind: report.kind, message: report.message, at: Date.now() });
    }
    console.error(
      `[storageHealth] write to ${report.stores.join(", ")} failed (${report.kind}): ${report.message}`,
    );
  }
  if (changed) emit();
}

/**
 * The current write problem, or null when every store that failed has since
 * accepted a write again. `kind` is "quota" when any failing store reported a
 * full quota or disk (the actionable case), else "storage".
 *
 * @returns {{kind: "quota"|"storage", stores: string[]} | null}
 */
export function getWriteProblem() {
  if (failing.size === 0) return null;
  const entries = [...failing.entries()];
  const kind = entries.some(([, f]) => f.kind === "quota") ? "quota" : "storage";
  return { kind, stores: entries.map(([store]) => store) };
}

function emit() {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new CustomEvent(STORAGE_HEALTH_EVENT, { detail: getWriteProblem() }));
}

/** Test hook: forget every recorded failure. */
export function resetStorageHealth() {
  failing.clear();
}

// ─── Persistence ──────────────────────────────────────────────────────────────

/**
 * Ask the engine to keep this origin's storage under disk pressure instead of
 * treating it as best-effort (evictable). For notes not yet synced IndexedDB
 * holds the only copy.
 *
 * Best effort, fire and forget: Android WebView and WebKitGTK never grant it
 * (the app's data lives in its private folder there, which the OS does not
 * clean up on its own); other engines may. Nothing in the UI depends on the
 * answer. Native builds only: in Firefox (the Nextcloud app in a browser) the
 * request shows a permission prompt, and that build keeps its notes on the
 * server. Never throws; an engine without the API counts as not persisted.
 *
 * @returns {Promise<boolean>} whether storage is persistent now
 */
export async function requestPersistentStorage() {
  const storage = globalThis.navigator?.storage;
  if (!storage?.persist) return false;
  let granted = false;
  try {
    granted = (await storage.persisted?.()) || (await storage.persist());
  } catch (error) {
    console.warn("[storageHealth] persistent storage request failed:", error);
  }
  console.log(`[storageHealth] persistent storage: ${granted ? "granted" : "not granted"}`);
  return granted;
}

// ─── Space ────────────────────────────────────────────────────────────────────

/**
 * Space used by the app's origin and space left for it.
 *
 * `free` prefers the device's real free disk space (`diskFree`, from the
 * native side where it is knowable: Android); otherwise the engine's quota
 * minus usage. The engine quota is a share of the disk, not the disk itself,
 * so on desktop the figure is "what the engine still allows".
 *
 * @param {{diskFree?: () => Promise<number|null>}} [deps]
 * @returns {Promise<{used: number|null, free: number|null, low: boolean}>}
 */
export async function getStorageSpace({ diskFree } = {}) {
  let used = null;
  let quotaFree = null;
  try {
    const estimate = await globalThis.navigator?.storage?.estimate?.();
    if (estimate && Number.isFinite(estimate.usage)) used = estimate.usage;
    if (estimate && Number.isFinite(estimate.quota) && Number.isFinite(estimate.usage)) {
      quotaFree = Math.max(0, estimate.quota - estimate.usage);
    }
  } catch (error) {
    console.warn("[storageHealth] storage estimate failed:", error);
  }

  let disk = null;
  if (diskFree) {
    try {
      const bytes = await diskFree();
      if (Number.isFinite(bytes)) disk = bytes;
    } catch (error) {
      console.warn("[storageHealth] free disk space unavailable:", error);
    }
  }

  // Whichever runs out first is what limits the next write.
  const candidates = [disk, quotaFree].filter((v) => v !== null);
  const free = candidates.length ? Math.min(...candidates) : null;
  return { used, free, low: free !== null && free < LOW_SPACE_BYTES };
}

/**
 * Free disk space from the native side, or null where it is not knowable
 * (desktop answers null; Android reports the data partition IndexedDB lives
 * on). Reuses the backup's `backup_free_space` command.
 *
 * @returns {Promise<number|null>}
 */
export async function nativeDiskFree() {
  const { invoke } = await import("@tauri-apps/api/core");
  const bytes = await invoke("backup_free_space");
  return typeof bytes === "number" ? bytes : null;
}
