/**
 * Recorded shifts replayed on text boxes (pdf_pages_design.md D11, §9 R9).
 *
 * Strokes and media follow the shifts of page operations and insert spaces
 * through the element merge (noteMerge.normalize). Boxes live in the note's
 * HTML, so they carry their own record (textBoxes.js):
 *
 *   data-y0   where the box's position was last set, by the user or by a page
 *             operation on the device that set it
 *   data-at   the clock stamp of that moment
 *   data-seen the shifts that device knew then (newest stamp per device)
 *
 * and its shown position is a pure function of the record and the note's
 * shifts: `y0` with every shift it had not seen replayed, oldest first, as
 * normalize replays them (below the line, strictly, each line first moved
 * through what the box's position already includes, shiftTransform.js; an
 * undo moves back exactly what the shift it undoes moved). So it can be worked out anywhere, any
 * number of times, with the same result.
 *
 * A box without a record (written before, or by an old client, which drops
 * the attributes) has seen every shift and is never replayed: it behaves as
 * boxes always did.
 *
 * Pure: no editor, no storage.
 */

import { stampDevice } from "./hlc.js";
import { EPSILON, shiftFor } from "./shiftTransform.js";
import {
  duplicateIdNamer,
  formatPosition,
  mayHaveBoxes,
  parseContent,
  serializeContent,
} from "./textBoxes.js";

/** Stamps sort as strings; a missing one is the lowest (as noteMerge compares them). */
function compareStamps(a, b) {
  const x = typeof a === "string" ? a : "";
  const y = typeof b === "string" ? b : "";
  return x < y ? -1 : x > y ? 1 : 0;
}

/** `data-seen` from a seen map (device -> newest stamp). */
export function encodeSeen(seen) {
  return Object.values(seen ?? {})
    .filter((stamp) => typeof stamp === "string" && stamp)
    .sort()
    .join(" ");
}

/** A seen map from `data-seen`. */
export function decodeSeen(text) {
  const seen = {};
  for (const stamp of String(text ?? "").split(/\s+/)) {
    const device = stampDevice(stamp);
    if (device && !(compareStamps(seen[device], stamp) >= 0)) seen[device] = stamp;
  }
  return seen;
}

const hasSeen = (seen, shift) => compareStamps(seen[stampDevice(shift.v)], shift.v) >= 0;

/**
 * A position set having seen `seen`, with the shifts it had not seen replayed.
 * @param {number} y0
 * @param {object} seen - device -> newest stamp
 * @param {Array<{v: string, y: number, delta: number, undoes?: string}>} shifts - oldest first
 */
export function replayFrom(y0, seen, shifts) {
  if (!Array.isArray(shifts) || shifts.length === 0) return y0;
  const byStamp = new Map(shifts.map((shift) => [shift.v, shift]));
  let y = y0;
  const applied = new Map(); // stamp -> the delta it moved the box by
  // A shift as it applies here: moved through what the position includes when
  // it comes (shiftTransform.js), as normalize does for strokes and media
  const effectOf = (shift) => shiftFor(shift, shifts, (t) => hasSeen(seen, t) || t.v < shift.v);
  for (const shift of shifts) {
    if (hasSeen(seen, shift)) continue;
    const target = shift.undoes ? byStamp.get(shift.undoes) : null;
    let delta;
    if (target && !hasSeen(seen, target)) {
      delta = applied.has(target.v) ? -applied.get(target.v) : 0;
    } else {
      const e = effectOf(shift);
      delta = y > e.y + EPSILON ? e.delta : 0;
    }
    if (delta === 0) continue;
    y += delta;
    applied.set(shift.v, delta);
  }
  return Math.round(y * 1000) / 1000;
}

/** Whether a box follows the shifts (it has a complete record). */
export function tracksShifts(box) {
  return typeof box?.y0 === "number" && typeof box.at === "string" && typeof box.seen === "string";
}

/**
 * What identifies a box's position for the three-way text merge: where and
 * when it was set, not where replays put it (a replay is not an edit).
 */
export function positionKey(box) {
  if (box?.y === null || box?.y === undefined) return "unplaced";
  if (!tracksShifts(box)) return `y=${formatPosition(box.y)}`;
  return `y0=${formatPosition(box.y0)}|at=${box.at}|seen=${box.seen}`;
}

/** The record a box gets when its position is set now, at `y`. */
export function positionRecord(y, stamp, seen) {
  return { y0: y, at: stamp, seen: encodeSeen(seen) };
}

/**
 * The note's HTML with every box that follows the shifts at its replayed
 * position. Unchanged (the same string) when nothing moves.
 * @param {string} html
 * @param {Array} shifts
 * @returns {string}
 */
export function normalizeContentBoxes(html, shifts) {
  if (!mayHaveBoxes(html) || !Array.isArray(shifts) || shifts.length === 0) return html;
  // Deterministic ids for what an old client duplicated, as the text merge uses
  const parsed = parseContent(html, {
    newId: duplicateIdNamer(),
  });
  let changed = false;
  for (const box of parsed.boxes) {
    if (!tracksShifts(box)) continue;
    const y = Math.max(0, replayFrom(box.y0, decodeSeen(box.seen), shifts));
    if (formatPosition(y) !== formatPosition(box.y)) {
      box.y = y;
      changed = true;
    }
  }
  return changed ? serializeContent(parsed) : html;
}
