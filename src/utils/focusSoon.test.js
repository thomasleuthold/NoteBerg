import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusSoon } from "./focusSoon.js";

describe("focusSoon", () => {
  let overlay;
  let first;
  let second;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <button id="outside">outside</button>
      <div class="modal-overlay"><input id="first" value="abc" /><input id="second" /></div>`;
    overlay = document.querySelector(".modal-overlay");
    first = document.getElementById("first");
    second = document.getElementById("second");
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("focuses the target after the delay", () => {
    focusSoon(first);
    expect(document.activeElement).not.toBe(first);
    vi.advanceTimersByTime(100);
    expect(document.activeElement).toBe(first);
  });

  it("leaves focus alone when the user is already typing in the dialog", () => {
    focusSoon(first);
    second.focus();
    vi.advanceTimersByTime(100);
    expect(document.activeElement).toBe(second);
  });

  it("takes focus from outside the dialog", () => {
    focusSoon(first);
    document.getElementById("outside").focus();
    vi.advanceTimersByTime(100);
    expect(document.activeElement).toBe(first);
  });

  it("selects the text when asked", () => {
    focusSoon(first, { select: true });
    vi.advanceTimersByTime(100);
    expect([first.selectionStart, first.selectionEnd]).toEqual([0, 3]);
  });

  it("uses the region given instead of the overlay", () => {
    const panel = document.createElement("div");
    const input = document.createElement("input");
    const other = document.createElement("button");
    panel.append(input, other);
    document.body.append(panel);
    focusSoon(input, { within: panel, delay: 0 });
    other.focus();
    vi.advanceTimersByTime(0);
    expect(document.activeElement).toBe(other);
    expect(overlay.contains(document.activeElement)).toBe(false);
  });

  it("does not need the global document, which is gone when a test file ends first", () => {
    vi.stubGlobal("document", undefined);
    try {
      focusSoon(first);
      expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(document.activeElement).toBe(first);
  });
});
