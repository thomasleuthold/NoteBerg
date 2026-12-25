import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../i18n/index.js", () => ({
  t: (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key),
}));
vi.mock("../config.js", () => ({ APP_FULL_VERSION: "9.9.9" }));

import { showSyncProgress } from "./footer.js";

describe("footer progress bar", () => {
  let status;
  let bar;
  beforeEach(() => {
    document.body.innerHTML =
      '<span class="sync-status" data-status="syncing"><span class="sync-indicator"></span><span class="sync-progress"></span></span>';
    status = document.querySelector(".sync-status");
    bar = document.querySelector(".sync-progress");
  });

  it("fills to the overall share once the size of the work is known", () => {
    showSyncProgress({ active: true, phase: "uploading", done: 3, total: 12, percent: 25 });
    expect(bar.style.width).toBe("25%");
    expect(bar.dataset.determinate).toBeDefined();
    expect(status.title).toBe('syncProgress.uploading:{"done":3,"total":12,"percent":25}');
  });

  it("keeps sliding while the server is looked at (no size yet)", () => {
    showSyncProgress({ active: true, phase: "listing", done: 0, total: 0, percent: null });
    expect(bar.dataset.determinate).toBeUndefined();
    expect(bar.style.width).toBe("");
  });

  it("goes back to sliding when the sync is over", () => {
    showSyncProgress({ active: true, phase: "saving", done: 1, total: 2, percent: 50 });
    showSyncProgress({ active: false });
    expect(bar.dataset.determinate).toBeUndefined();
    expect(bar.style.width).toBe("");
  });
});
