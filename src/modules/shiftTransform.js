/**
 * Recorded shifts as an element replays them (pdf_pages_design.md §9, R8).
 *
 * A shift is a line: "below `y`, move by `delta`" (an insert, delta > 0, or a
 * removal of the range (y + delta, y], delta < 0). Its line is measured in the
 * note as its device had it when recording: with the shifts it had seen
 * (`seen`, newest stamp per device). An element's position is measured with
 * the shifts its edit had seen, and with those it has replayed since.
 *
 * Two shifts recorded without seeing each other (page operations on two
 * devices, offline) are measured in different notes: one's line must be moved
 * through the other before it applies to an element that already has the
 * other. Replayed raw, a removal's line lands on the wrong page and the pages
 * and their content drift apart.
 *
 * shiftFor() gives a shift's line and delta as they apply to one element:
 * moved through every shift the element's position already includes and the
 * shift had not seen. That is a pure function of the shift, the element's
 * `seen` and the note's shifts, so merges agree however they are grouped.
 *
 * A shift recorded without `seen` (before shifts carried it, or by an old
 * client) is taken as having seen every older shift: it applies raw, as
 * shifts always did.
 *
 * Pure: no editor, no storage.
 */

import { stampDevice } from "./hlc.js";

/**
 * Positions closer than this are the same place: page heights are not whole
 * numbers (an A4 page as wide as the content), and sums of them differ in the
 * last bits depending on the order they were added in.
 */
export const EPSILON = 1e-4;

/** Rounded as merged positions are (noteMerge `shifted`). */
const round = (y) => Math.round(y * 1e6) / 1e6;

/** Stamps sort as strings; a missing one is the lowest. */
function compareStamps(a, b) {
  const x = typeof a === "string" ? a : "";
  const y = typeof b === "string" ? b : "";
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * A shift's `seen` as stored: the newest stamp per other device it knew,
 * space separated (a device always knows its own shifts), as boxes store theirs.
 * @param {object|null} known - device -> newest stamp (knownShifts)
 * @param {string} device - the recording device
 */
export function encodeShiftSeen(known, device) {
  return Object.entries(known ?? {})
    .filter(([d, stamp]) => d !== device && typeof stamp === "string" && stamp)
    .map(([, stamp]) => stamp)
    .sort()
    .join(" ");
}

const decoded = new Map();
/** A seen map (device -> newest stamp) from a shift's stored `seen`. */
function seenOf(shift) {
  const text = shift.seen;
  if (typeof text !== "string") return text ?? {};
  let seen = decoded.get(text);
  if (!seen) {
    seen = {};
    for (const stamp of text.split(" ")) {
      const device = stampDevice(stamp);
      if (device && compareStamps(seen[device], stamp) < 0) seen[device] = stamp;
    }
    if (decoded.size > 5000) decoded.clear();
    decoded.set(text, seen);
  }
  return seen;
}

/** Whether a seen map (device -> newest stamp) includes a shift. */
export function seenIncludes(seen, shift) {
  return compareStamps(seen?.[stampDevice(shift.v)], shift.v) >= 0;
}

/** Whether shift `a` was recorded knowing shift `b`. */
export function shiftSaw(a, b) {
  if (compareStamps(b.v, a.v) >= 0) return false; // a stamp never sees a later one
  if (a.seen === undefined) return true; // recorded before shifts carried `seen`: as always
  if (stampDevice(a.v) === stampDevice(b.v)) return true; // a device knows its own
  return seenIncludes(seenOf(a), b);
}

/**
 * A line moved through shift `t`.
 * @param {number} y
 * @param {object} t - the shift moved through
 * @param {"before"|"after"|{v: string}} tie - at an insert's own line: moved
 *   ("before" it), left ("after" it), or decided by stamp (the older insert first)
 */
function moveLine(y, t, tie) {
  if (t.delta > 0) {
    if (y > t.y + EPSILON) return round(y + t.delta);
    if (y < t.y - EPSILON) return y;
    const moves = tie === "before" || (typeof tie === "object" && compareStamps(t.v, tie.v) < 0);
    return moves ? round(y + t.delta) : y;
  }
  const lo = t.y + t.delta;
  if (y >= t.y - EPSILON) return round(y + t.delta);
  if (y > lo + EPSILON) return round(lo); // inside the removed range: where it was
  return y;
}

/** Per list of shifts (one merge): results by shift and what it was moved through. */
const memos = new WeakMap();

/**
 * Shift `s` as it applies to an element: its line and delta moved through
 * every shift the element's position includes that `s` had not seen. Each of
 * those is itself first measured in the note `s` is measured in (moved
 * through what `s` had seen, and the ones passed before it, that it had not),
 * so two lines are only ever compared within one note.
 * @param {object} s
 * @param {Array} shifts - the note's shifts, oldest first
 * @param {(t: object) => boolean} inFrame - whether the element's position
 *   includes `t` (seen by its edit, or replayed or passed before `s`)
 * @returns {{y: number, delta: number}}
 */
export function shiftFor(s, shifts, inFrame) {
  if (s.seen === undefined) return { y: s.y, delta: s.delta };
  // Only the shifts s had not seen matter: the result is a function of those
  const through = [];
  for (const t of shifts) {
    if (t.v !== s.v && !shiftSaw(s, t) && inFrame(t)) through.push(t);
  }
  if (through.length === 0) return { y: s.y, delta: s.delta };
  let memo = memos.get(shifts);
  if (!memo) {
    memo = new Map();
    memos.set(shifts, memo);
  }
  const key = `${s.v}|${through.map((t) => t.v).join(",")}`;
  const known = memo.get(key);
  if (known) return known;

  let y = s.y;
  let lo = s.delta < 0 ? s.y + s.delta : null;
  // What s's line includes so far: what it had seen, and each shift moved through
  const passed = new Set();
  for (const t of through) {
    // t's own line measured in the note s's line is measured in now
    const own = {
      v: t.v,
      ...shiftFor(t, shifts, (u) => u.v !== s.v && (shiftSaw(s, u) || passed.has(u.v))),
    };
    if (lo === null) {
      y = moveLine(y, own, s);
    } else {
      // A removed range: its start goes after what was inserted at it, its
      // end before; removed twice (the same page on two devices), it shrinks
      lo = moveLine(lo, own, "before");
      y = moveLine(y, own, "after");
    }
    passed.add(t.v);
  }
  const result = { y, delta: lo === null ? s.delta : Math.min(0, round(lo - y)) };
  memo.set(key, result);
  return result;
}
