/**
 * observeWrites must (1) stay transparent — same results, same rejections, the
 * real `this` — and (2) report, per store, whether a write reached storage,
 * counting only refusals by storage itself (quota, engine I/O errors).
 *
 * The fake handle models what `idb` does: shortcut writes return a promise that
 * rejects with the request's DOMException, and a readwrite transaction exposes
 * `done`, which rejects with the transaction's error when it aborts.
 */

import { describe, expect, it, vi } from "vitest";
import { observeWrites, storageFailureKind } from "./writeObserver.js";

const quotaError = () => new DOMException("The quota has been exceeded.", "QuotaExceededError");
const unknownError = () => new DOMException("Internal error writing to disk", "UnknownError");

function fakeDb({ putResult, doneResult } = {}) {
  const db = {
    name: "noteberg",
    put: vi.fn(function () {
      // idb's shortcuts call this.transaction internally: `this` must be the real handle
      if (this !== db) throw new Error("called with the wrong this");
      return putResult ?? Promise.resolve("key");
    }),
    get: vi.fn(() => Promise.resolve({ id: "a" })),
    transaction: vi.fn(function (stores, mode) {
      if (this !== db) throw new Error("called with the wrong this");
      return { mode, stores, done: doneResult ?? Promise.resolve() };
    }),
  };
  return db;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("observeWrites", () => {
  it("passes calls, results and properties through unchanged", async () => {
    const db = fakeDb();
    const observed = observeWrites(db, vi.fn());

    expect(observed.name).toBe("noteberg");
    expect(await observed.get("notes", "a")).toEqual({ id: "a" });
    expect(await observed.put("notes", { id: "a" })).toBe("key");
    expect(db.put).toHaveBeenCalledWith("notes", { id: "a" });
  });

  it("reports a successful write for its store", async () => {
    const report = vi.fn();
    await observeWrites(fakeDb(), report).put("noteContent", {});
    await flush();
    expect(report).toHaveBeenCalledWith({ ok: true, stores: ["noteContent"] });
  });

  it("reports a quota refusal and still rejects for the caller", async () => {
    const report = vi.fn();
    const observed = observeWrites(fakeDb({ putResult: Promise.reject(quotaError()) }), report);

    await expect(observed.put("files", {})).rejects.toMatchObject({ name: "QuotaExceededError" });
    await flush();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, stores: ["files"], kind: "quota" }),
    );
  });

  it("reports a failed readwrite transaction for all its stores", async () => {
    const report = vi.fn();
    const observed = observeWrites(fakeDb({ doneResult: Promise.reject(unknownError()) }), report);

    const tx = observed.transaction(["notes", "noteContent"], "readwrite");
    await expect(tx.done).rejects.toMatchObject({ name: "UnknownError" });
    await flush();
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, stores: ["notes", "noteContent"], kind: "storage" }),
    );
  });

  it("does not observe read-only transactions", async () => {
    const report = vi.fn();
    observeWrites(fakeDb(), report).transaction("notes");
    await flush();
    expect(report).not.toHaveBeenCalled();
  });

  it("ignores failures that are not storage refusals", async () => {
    // A transaction aborted on purpose, or a constraint error, says nothing
    // about storage: neither a warning nor a recovery.
    const report = vi.fn();
    const aborted = new DOMException("aborted", "AbortError");
    const observed = observeWrites(fakeDb({ putResult: Promise.reject(aborted) }), report);

    await expect(observed.put("notes", {})).rejects.toBe(aborted);
    await flush();
    expect(report).not.toHaveBeenCalled();
  });

  it("adds no unhandled rejection when the caller never awaits a failing transaction", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const done = Promise.reject(quotaError());
      done.catch(() => {}); // the caller's own copy; ours must be handled by the observer
      observeWrites(fakeDb({ doneResult: done }), vi.fn()).transaction("notes", "readwrite");
      await flush();
      await flush();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("storageFailureKind", () => {
  it("classifies storage refusals", () => {
    expect(storageFailureKind(quotaError())).toBe("quota");
    expect(storageFailureKind(unknownError())).toBe("storage");
    expect(storageFailureKind(new DOMException("x", "AbortError"))).toBeNull();
    expect(storageFailureKind(new Error("share is read-only"))).toBeNull();
    expect(storageFailureKind(undefined)).toBeNull();
  });
});
