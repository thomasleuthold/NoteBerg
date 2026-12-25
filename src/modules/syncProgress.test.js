import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginSyncProgress,
  describeSyncProgress,
  endSyncProgress,
  finishSyncPhase,
  getSyncProgress,
  onSyncProgress,
  startSyncPhase,
  tickSyncProgress,
} from "./syncProgress.js";

afterEach(() => {
  endSyncProgress();
  vi.useRealTimers();
});

describe("sync progress", () => {
  it("is idle when no sync runs, and nothing it is told changes that", () => {
    startSyncPhase("downloading", 10);
    tickSyncProgress();
    expect(getSyncProgress()).toEqual({ active: false });
  });

  it("starts in the listing phase, which has no total and no percentage", () => {
    beginSyncProgress();
    expect(getSyncProgress()).toMatchObject({
      active: true,
      phase: "listing",
      total: 0,
      done: 0,
      percent: null,
    });
  });

  it("counts items of the phase, and the overall percentage follows from all planned work", () => {
    beginSyncProgress();
    startSyncPhase("downloading", 4);
    tickSyncProgress();
    expect(getSyncProgress()).toMatchObject({
      phase: "downloading",
      done: 1,
      total: 4,
      percent: 25,
    });
    tickSyncProgress();
    tickSyncProgress();
    tickSyncProgress();
    expect(getSyncProgress().percent).toBe(100);

    // Work that becomes known later is added to the whole: the share can only be as good as the plan
    startSyncPhase("uploading", 4);
    expect(getSyncProgress()).toMatchObject({ phase: "uploading", done: 0, total: 4, percent: 50 });
    tickSyncProgress();
    expect(getSyncProgress().percent).toBe(63); // 5 of 8
  });

  it("never counts beyond a phase's plan", () => {
    beginSyncProgress();
    startSyncPhase("uploading", 2);
    for (let i = 0; i < 5; i++) tickSyncProgress();
    expect(getSyncProgress()).toMatchObject({ done: 2, total: 2, percent: 100 });
  });

  it("finishing a phase books the items it did not need (skipped, failed or deleted ones)", () => {
    beginSyncProgress();
    startSyncPhase("uploading", 5);
    tickSyncProgress();
    tickSyncProgress();
    finishSyncPhase();
    expect(getSyncProgress()).toMatchObject({ done: 5, total: 5, percent: 100 });
  });

  it("a phase with nothing to do changes nothing: the label and the percentage stay", () => {
    beginSyncProgress();
    startSyncPhase("downloading", 0);
    expect(getSyncProgress()).toMatchObject({ phase: "listing", total: 0, percent: null });
    startSyncPhase("uploading", 2);
    tickSyncProgress();
    expect(getSyncProgress().percent).toBe(50);
  });

  it("never goes down within a phase", () => {
    beginSyncProgress();
    startSyncPhase("downloading", 7);
    let last = 0;
    for (let i = 0; i < 9; i++) {
      tickSyncProgress();
      const { percent } = getSyncProgress();
      expect(percent).toBeGreaterThanOrEqual(last);
      last = percent;
    }
  });

  it("tells listeners, at most a few times a second, and always at a phase change and at the end", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const seen = [];
    const off = onSyncProgress((p) => seen.push({ ...p }));
    beginSyncProgress();
    startSyncPhase("downloading", 100);
    seen.length = 0;
    for (let i = 0; i < 50; i++) tickSyncProgress(); // all within the same instant
    expect(seen.length).toBeLessThanOrEqual(1);

    vi.advanceTimersByTime(1000);
    tickSyncProgress();
    expect(seen.at(-1).done).toBe(51);

    startSyncPhase("uploading", 3);
    expect(seen.at(-1).phase).toBe("uploading");
    endSyncProgress();
    expect(seen.at(-1)).toEqual({ active: false });
    off();
  });

  it("a listener that is removed hears nothing more, and one that throws does not stop the others", () => {
    const quiet = vi.fn();
    const heard = vi.fn();
    const off = onSyncProgress(quiet);
    onSyncProgress(() => {
      throw new Error("broken listener");
    });
    onSyncProgress(heard);
    off();
    beginSyncProgress();
    expect(quiet).not.toHaveBeenCalled();
    expect(heard).toHaveBeenCalled();
  });

  it("a new sync starts from zero", () => {
    beginSyncProgress();
    startSyncPhase("downloading", 3);
    tickSyncProgress();
    endSyncProgress();
    beginSyncProgress();
    expect(getSyncProgress()).toMatchObject({ phase: "listing", done: 0, total: 0, percent: null });
  });
});

describe("time per step", () => {
  it("is logged when the sync ends, so a slow one shows where it waited", () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    beginSyncProgress();
    vi.advanceTimersByTime(4000);
    startSyncPhase("downloading", 2);
    vi.advanceTimersByTime(1500);
    startSyncPhase("uploading", 1);
    vi.advanceTimersByTime(250);
    endSyncProgress();
    const line = log.mock.calls.map((c) => c[0]).find((l) => String(l).includes("Time per step"));
    log.mockRestore();
    expect(line).toBe(
      "[Sync] Time per step: listing 4000 ms, downloading 1500 ms, uploading 250 ms",
    );
  });
});

describe("describeSyncProgress", () => {
  const t = (key, params = {}) =>
    `${key}${Object.keys(params).length ? JSON.stringify(params) : ""}`;

  it("names the phase with its count and the overall share", () => {
    expect(
      describeSyncProgress(
        { active: true, phase: "downloading", done: 12, total: 340, percent: 3 },
        t,
      ),
    ).toBe('syncProgress.downloading{"done":12,"total":340,"percent":3}');
  });

  it("has a text without numbers while the server is looked at", () => {
    expect(
      describeSyncProgress({ active: true, phase: "listing", done: 0, total: 0, percent: null }, t),
    ).toBe("syncProgress.listing");
  });

  it("says nothing when no sync runs", () => {
    expect(describeSyncProgress({ active: false }, t)).toBe("");
  });
});
