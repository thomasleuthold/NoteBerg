/**
 * Shifts recorded on two devices without seeing each other, as an element
 * replays them (pdf_pages_design.md §9, R10): each line is moved through what the
 * element's position already includes.
 */
import { describe, expect, it } from "vitest";
import { encodeShiftSeen, shiftFor, shiftSaw } from "./shiftTransform.js";

const stamp = (t, device) => `${String(t).padStart(9, "0")}-000-${device}`;
const shift = (t, device, y, delta, seen = "") => ({
  v: stamp(t, device),
  y,
  delta,
  seen,
  pages: true,
});

// Pages p1 0..300, p2 300..500, p3 500..800 on both devices
describe("shiftFor", () => {
  it("moves a removal's range through a removal above it the other device made", () => {
    const a = shift(1, "aaaa", 300, -300); // a removes p1
    const b = shift(2, "bbbb", 500, -200); // b removes p2, not knowing
    const shifts = [a, b];
    // An element that has a's removal: b's range is (0, 200] there
    expect(shiftFor(b, shifts, (t) => t === a)).toEqual({ y: 200, delta: -200 });
    // One that has neither: b applies raw (a comes after it there)
    expect(shiftFor(b, shifts, () => false)).toEqual({ y: 500, delta: -200 });
  });

  it("applies a page removed on both devices once", () => {
    const a = shift(1, "aaaa", 500, -200);
    const b = shift(2, "bbbb", 500, -200);
    expect(shiftFor(b, [a, b], (t) => t === a)).toEqual({ y: 300, delta: 0 });
  });

  it("keeps a removal clear of pages the other device inserted at its start", () => {
    const a = shift(1, "aaaa", 300, 1000); // a inserts after p1
    const b = shift(2, "bbbb", 500, -200); // b removes p2
    expect(shiftFor(b, [a, b], (t) => t === a)).toEqual({ y: 1500, delta: -200 });
  });

  it("puts two inserts at one place in stamp order", () => {
    const a = shift(1, "aaaa", 300, 1000);
    const b = shift(2, "bbbb", 300, 400);
    // The older insert first: b's goes below a's, a's stays where it was
    expect(shiftFor(b, [a, b], (t) => t === a).y).toBe(1300);
    expect(shiftFor(a, [a, b], (t) => t === b).y).toBe(300);
  });

  it("measures the line it is moved through in the same note first", () => {
    // b inserted a page after p1 (300, +1000); a, having seen that, inserted
    // one at 1300 (+500); c, having seen neither, removed p2 (500, -200)
    const b = shift(1, "bbbb", 300, 1000);
    const a = shift(2, "aaaa", 1300, 500, encodeShiftSeen({ bbbb: stamp(1, "bbbb") }, "aaaa"));
    const c = shift(3, "cccc", 500, -200);
    const shifts = [b, a, c];
    // For an element with b and a, c's range is p2's place there: (1300, 1500]
    // moved below a's insert at 1300: (1800, 2000]
    expect(shiftFor(c, shifts, (t) => t === a || t === b)).toEqual({ y: 2000, delta: -200 });
  });

  it("applies a shift recorded before shifts carried `seen` raw, as always", () => {
    const a = shift(1, "aaaa", 300, -300);
    const legacy = { v: stamp(2, "bbbb"), y: 500, delta: -200 };
    expect(shiftFor(legacy, [a, legacy], () => true)).toEqual({ y: 500, delta: -200 });
    expect(shiftSaw(legacy, a)).toBe(true);
  });

  it("knows a device's own shifts, and only stores the others' newest", () => {
    const a1 = shift(1, "aaaa", 0, 10);
    const a2 = shift(3, "aaaa", 0, 10, "");
    const b1 = shift(2, "bbbb", 0, 10);
    expect(shiftSaw(a2, a1)).toBe(true);
    expect(shiftSaw(a2, b1)).toBe(false);
    expect(encodeShiftSeen({ aaaa: a1.v, bbbb: b1.v }, "aaaa")).toBe(b1.v);
  });
});
