/**
 * The warning strip: a write failure is shown without a way to dismiss it and
 * disappears only once storage accepts writes again; low space is a
 * dismissable heads-up; a write failure takes precedence over low space.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../i18n/index.js", () => ({ t: (key) => key }));

const space = vi.fn();
vi.mock("../modules/storage_health/storageHealth.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getStorageSpace: (...args) => space(...args) };
});

const { initStorageWarning, _resetStorageWarning } = await import("./storageWarning.js");
const { reportWrite, resetStorageHealth } = await import(
  "../modules/storage_health/storageHealth.js"
);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const strip = () => document.querySelector(".storage-warning");

beforeEach(() => {
  document.body.innerHTML = '<div id="app"><header id="toolbar"></header><main></main></div>';
  resetStorageHealth();
  vi.spyOn(console, "error").mockImplementation(() => {});
  space.mockResolvedValue({ used: 0, free: 10 ** 10, low: false });
});

afterEach(() => {
  _resetStorageWarning();
  vi.restoreAllMocks();
});

describe("storage warning strip", () => {
  it("is hidden while storage is healthy, right under the toolbar", async () => {
    initStorageWarning();
    await flush();
    expect(strip().hidden).toBe(true);
    expect(document.getElementById("toolbar").nextElementSibling).toBe(strip());
  });

  it("shows a write failure without a dismiss button until the store recovers", async () => {
    initStorageWarning();
    await flush();

    reportWrite({ ok: false, stores: ["noteContent"], kind: "quota", message: "full" });
    expect(strip().hidden).toBe(false);
    expect(strip().textContent).toContain("storageWarning.writeFailedFull");
    expect(strip().querySelector("button")).toBeNull();

    reportWrite({ ok: true, stores: ["settings"] }); // another store: still failing
    expect(strip().hidden).toBe(false);

    reportWrite({ ok: true, stores: ["noteContent"] });
    expect(strip().hidden).toBe(true);
  });

  it("names a non-quota failure as a storage error", async () => {
    initStorageWarning();
    reportWrite({ ok: false, stores: ["files"], kind: "storage", message: "io" });
    expect(strip().textContent).toContain("storageWarning.writeFailedError");
  });

  it("shows low space at startup, dismissable", async () => {
    space.mockResolvedValue({ used: 0, free: 1, low: true });
    initStorageWarning();
    await flush();

    expect(strip().hidden).toBe(false);
    expect(strip().textContent).toContain("storageWarning.lowSpace");
    strip().querySelector("button").click();
    expect(strip().hidden).toBe(true);
  });

  it("gives a write failure precedence over low space", async () => {
    space.mockResolvedValue({ used: 0, free: 1, low: true });
    initStorageWarning();
    await flush();

    reportWrite({ ok: false, stores: ["notes"], kind: "quota", message: "full" });
    expect(strip().textContent).toContain("storageWarning.writeFailedFull");
    expect(strip().querySelector("button")).toBeNull();
  });
});
