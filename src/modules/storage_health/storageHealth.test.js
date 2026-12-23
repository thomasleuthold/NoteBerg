/**
 * storageHealth requirements:
 * - a store that failed stays failing until a write to that same store
 *   succeeds; a write to another store does not clear it;
 * - listeners hear about changes of the failing set, not every write;
 * - persistent storage is requested once and never throws;
 * - free space is whichever runs out first: the disk or the engine's quota.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getStorageSpace,
  getWriteProblem,
  LOW_SPACE_BYTES,
  reportWrite,
  requestPersistentStorage,
  resetStorageHealth,
  STORAGE_HEALTH_EVENT,
} from "./storageHealth.js";

const fail = (stores, kind = "quota") => ({ ok: false, stores, kind, message: "x" });
const ok = (stores) => ({ ok: true, stores });

let originalStorage;

beforeEach(() => {
  resetStorageHealth();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  originalStorage = Object.getOwnPropertyDescriptor(navigator, "storage");
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalStorage) Object.defineProperty(navigator, "storage", originalStorage);
  else delete navigator.storage;
});

function setStorage(storage) {
  Object.defineProperty(navigator, "storage", { value: storage, configurable: true });
}

describe("write problems", () => {
  it("is clear when nothing failed", () => {
    expect(getWriteProblem()).toBeNull();
  });

  it("stays failing until the same store accepts a write again", () => {
    reportWrite(fail(["noteContent", "notes"]));
    reportWrite(ok(["settings"]));
    expect(getWriteProblem()).toEqual({ kind: "quota", stores: ["noteContent", "notes"] });

    reportWrite(ok(["notes"]));
    expect(getWriteProblem()?.stores).toEqual(["noteContent"]);

    reportWrite(ok(["noteContent"]));
    expect(getWriteProblem()).toBeNull();
  });

  it("calls a mix of quota and other failures a quota problem (the actionable one)", () => {
    reportWrite(fail(["files"], "storage"));
    expect(getWriteProblem()?.kind).toBe("storage");
    reportWrite(fail(["notes"], "quota"));
    expect(getWriteProblem()?.kind).toBe("quota");
  });

  it("notifies listeners when the failing set changes, not on every write", () => {
    const listener = vi.fn();
    window.addEventListener(STORAGE_HEALTH_EVENT, listener);
    try {
      reportWrite(ok(["notes"])); // nothing was failing
      reportWrite(fail(["notes"]));
      reportWrite(fail(["notes"])); // already failing
      reportWrite(ok(["notes"]));
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener.mock.calls[0][0].detail).toEqual({ kind: "quota", stores: ["notes"] });
      expect(listener.mock.calls[1][0].detail).toBeNull();
    } finally {
      window.removeEventListener(STORAGE_HEALTH_EVENT, listener);
    }
  });

  it("ignores malformed reports", () => {
    reportWrite(undefined);
    reportWrite({ ok: false });
    expect(getWriteProblem()).toBeNull();
  });
});

describe("requestPersistentStorage", () => {
  it("does not ask again when already persisted", async () => {
    const persist = vi.fn();
    setStorage({ persisted: vi.fn().mockResolvedValue(true), persist });
    expect(await requestPersistentStorage()).toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it("asks when not yet persisted and reports the answer", async () => {
    setStorage({
      persisted: vi.fn().mockResolvedValue(false),
      persist: vi.fn().mockResolvedValue(false),
    });
    expect(await requestPersistentStorage()).toBe(false);
  });

  it("never throws: a failing or missing API counts as not persisted", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setStorage({ persisted: vi.fn().mockRejectedValue(new Error("nope")), persist: vi.fn() });
    expect(await requestPersistentStorage()).toBe(false);
    setStorage(undefined);
    expect(await requestPersistentStorage()).toBe(false);
  });
});

describe("getStorageSpace", () => {
  const MB = 1024 * 1024;

  it("uses the engine quota when the disk is not knowable", async () => {
    setStorage({ estimate: vi.fn().mockResolvedValue({ usage: 100 * MB, quota: 1000 * MB }) });
    expect(await getStorageSpace({ diskFree: async () => null })).toEqual({
      used: 100 * MB,
      free: 900 * MB,
      low: false,
    });
  });

  it("takes whichever runs out first, and flags low space", async () => {
    setStorage({ estimate: vi.fn().mockResolvedValue({ usage: 100 * MB, quota: 1000 * MB }) });
    const space = await getStorageSpace({ diskFree: async () => 50 * MB });
    expect(space.free).toBe(50 * MB);
    expect(space.low).toBe(50 * MB < LOW_SPACE_BYTES);
  });

  it("reports unknown values as null instead of failing", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setStorage({ estimate: vi.fn().mockRejectedValue(new Error("no")) });
    expect(
      await getStorageSpace({
        diskFree: async () => {
          throw new Error("no plugin");
        },
      }),
    ).toEqual({ used: null, free: null, low: false });
  });
});
