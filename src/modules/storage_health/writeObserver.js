/**
 * Watches the writes made through an `idb` database handle and reports, per
 * object store, whether they reached storage.
 *
 * Why: a failed IndexedDB write (disk full, quota, a storage-engine error) was
 * only ever logged to the console, so a note could look saved when it was not.
 * Wrapping the handle once covers every write path (the ~30 writes in
 * storage.js and those of the stroke worker) without touching each of them.
 *
 * The wrapper is transparent: every call goes to the real handle with the real
 * `this`, returns the very same promise or transaction, and a rejection still
 * reaches the caller. Observation happens on a side branch that swallows its own
 * copy of the error, so no unhandled rejection is added.
 *
 * Pure module (no window, no DOM): used on the main thread and in workers.
 */

/** idb shortcut methods that write. `clear` and `delete` count: a full disk can refuse them too. */
const WRITE_SHORTCUTS = new Set(["put", "add", "delete", "clear"]);

/**
 * Whether an error means storage itself refused the write, as opposed to the
 * app refusing it (a share restriction, a merge conflict, a bug).
 *
 * - QuotaExceededError: the origin's quota or the disk is full.
 * - UnknownError: what Chromium reports for disk I/O failures underneath
 *   IndexedDB (including a full disk on some platforms).
 *
 * @param {unknown} error
 * @returns {"quota" | "storage" | null}
 */
export function storageFailureKind(error) {
  const name = error?.name ?? error?.inner?.name;
  if (name === "QuotaExceededError") return "quota";
  if (name === "UnknownError") return "storage";
  return null;
}

/**
 * @typedef {{ok: true, stores: string[]} | {ok: false, stores: string[], kind: "quota"|"storage", message: string}} WriteReport
 */

/**
 * @template T
 * @param {T} db - an `idb` IDBPDatabase (or anything shaped like it)
 * @param {(report: WriteReport) => void} report - called once per settled write
 * @returns {T}
 */
export function observeWrites(db, report) {
  const settle = (stores, promise) => {
    if (!promise || typeof promise.then !== "function") return;
    promise.then(
      () => safeReport(report, { ok: true, stores }),
      (error) => {
        const kind = storageFailureKind(error);
        // Not a storage problem (aborted on purpose, constraint, app refusal):
        // nothing to tell the user about storage, and nothing healed either.
        if (!kind) return;
        safeReport(report, { ok: false, stores, kind, message: String(error?.message ?? error) });
      },
    );
  };

  return new Proxy(db, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;

      if (prop === "transaction") {
        return (storeNames, mode, ...rest) => {
          const tx = value.call(target, storeNames, mode, ...rest);
          if (mode === "readwrite") settle(toList(storeNames), tx?.done);
          return tx;
        };
      }

      if (typeof prop === "string" && WRITE_SHORTCUTS.has(prop)) {
        return (storeName, ...rest) => {
          const result = value.call(target, storeName, ...rest);
          settle(toList(storeName), result);
          return result;
        };
      }

      return value.bind(target);
    },
  });
}

function toList(storeNames) {
  if (typeof storeNames === "string") return [storeNames];
  return Array.from(storeNames ?? []);
}

function safeReport(report, entry) {
  try {
    report(entry);
  } catch (error) {
    console.error("[storageHealth] write report failed:", error);
  }
}
