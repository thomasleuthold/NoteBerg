import { describe, expect, it, vi } from "vitest";
import { renderSyncProgressLine, runManualSync } from "./syncProgressLine.js";

describe("the sync progress line in the settings", () => {
  it("shows the footer's spinner before the text", () => {
    const el = document.createElement("span");
    renderSyncProgressLine(el, "Downloading 3 of 10");
    expect(el.querySelector(".sync-spinner")?.textContent).toBe("↻");
    expect(el.textContent).toBe("↻ Downloading 3 of 10");
    expect(el.firstElementChild.getAttribute("aria-hidden")).toBe("true");
  });

  it("keeps one spinner when the text changes, so the turn does not restart", () => {
    const el = document.createElement("span");
    renderSyncProgressLine(el, "one");
    const spinner = el.querySelector(".sync-spinner");
    renderSyncProgressLine(el, "two");
    expect(el.querySelectorAll(".sync-spinner")).toHaveLength(1);
    expect(el.querySelector(".sync-spinner")).toBe(spinner);
    expect(el.textContent).toBe("↻ two");
  });

  it("is replaced completely by the result line", () => {
    const el = document.createElement("span");
    renderSyncProgressLine(el, "working");
    el.textContent = "Done";
    expect(el.querySelector(".sync-spinner")).toBeNull();
  });

  it("puts the text in as text, never as markup", () => {
    const el = document.createElement("span");
    renderSyncProgressLine(el, "<img src=x onerror=alert(1)>");
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toContain("<img");
  });
});

describe("runManualSync", () => {
  const labels = {
    syncing: "Syncing",
    skipped: "Skipped",
    failed: (err) => `Failed: ${err.message}`,
  };

  it("disables the button, shows progress updates, and restores state on completion", async () => {
    const button = document.createElement("button");
    button.textContent = "Sync now";
    const statusEl = document.createElement("span");
    const { beginSyncProgress, endSyncProgress, startSyncPhase } = await import(
      "../modules/syncProgress.js"
    );

    let finish;
    const performSync = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );

    const pending = runManualSync({
      button,
      statusEl,
      performSync,
      t: (k) => k,
      labels,
      busyButtonText: "Working...",
      idleButtonText: "Sync now",
      formatComplete: (res) => ({ text: `Done ${res.count}`, color: "green" }),
    });

    expect(button.disabled).toBe(true);
    expect(button.textContent).toBe("Working...");
    expect(statusEl.textContent).toBe("↻ Syncing");

    beginSyncProgress();
    startSyncPhase("downloading", 2);
    expect(statusEl.textContent).toContain("syncProgress.downloading");
    endSyncProgress();

    finish({ count: 3 });
    await pending;

    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Sync now");
    expect(statusEl.textContent).toBe("Done 3");
    expect(statusEl.style.color).toBe("green");
  });

  it("handles skipped syncs and thrown errors cleanly", async () => {
    const button = document.createElement("button");
    const statusEl = document.createElement("span");

    await runManualSync({
      button,
      statusEl,
      performSync: async () => null,
      t: (k) => k,
      labels,
      formatComplete: () => ({ text: "unreachable", color: "green" }),
    });
    expect(statusEl.textContent).toBe("Skipped");
    expect(button.disabled).toBe(false);

    await runManualSync({
      button,
      statusEl,
      performSync: async () => {
        throw new Error("network down");
      },
      t: (k) => k,
      labels,
      formatComplete: () => ({ text: "unreachable", color: "green" }),
    });
    expect(statusEl.textContent).toBe("Failed: network down");
    expect(button.disabled).toBe(false);
  });
});
