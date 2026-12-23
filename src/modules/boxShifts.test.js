/**
 * Text boxes follow recorded shifts (pdf_pages_design.md D11, §9 R9): the replay
 * itself, and the real text merge with box records, in the scenarios the
 * phase 0 spike verified on a model.
 */
import { describe, expect, it } from "vitest";
import {
  decodeSeen,
  encodeSeen,
  normalizeContentBoxes,
  positionKey,
  positionRecord,
  replayFrom,
} from "./boxShifts.js";
import { createClock } from "./hlc.js";
import { parseContent } from "./textBoxes.js";
import { mergeContent } from "./textMerge.js";

const a = createClock({ device: "aaaa", wall: () => 1_700_000_000_000 });
const b = createClock({ device: "bbbb", wall: () => 1_700_000_000_000 });

// Device a removes an empty page 300..500 (its end is the line)
const removal = { v: a.now(), y: 500, delta: -200 };

const box = (id, y, record, inner = "<p>t</p>") => {
  const extra = record
    ? ` data-y0="${record.y0}" data-at="${record.at}" data-seen="${record.seen}"`
    : "";
  return `<div class="text-box" data-box-id="${id}" data-x="10" data-y="${y}" data-w="300"${extra}>${inner}</div>`;
};
const yOf = (html, id) => parseContent(html).boxes.find((x) => x.id === id)?.y;

describe("replayFrom", () => {
  it("replays the shifts a position had not seen, below their line", () => {
    expect(replayFrom(700, {}, [removal])).toBe(500);
    expect(replayFrom(400, {}, [removal])).toBe(400);
    expect(replayFrom(700, { aaaa: removal.v }, [removal])).toBe(700);
  });

  it("moves back exactly what an undone shift moved (undoes)", () => {
    const undo = { v: a.now(), y: 300, delta: 200, undoes: removal.v };
    expect(replayFrom(700, {}, [removal, undo])).toBe(700);
    // On the removed page, not moved by the removal: its undo leaves it too
    expect(replayFrom(400, {}, [removal, undo])).toBe(400);
  });
});

describe("seen records", () => {
  it("round-trip as the newest stamp per device", () => {
    const seen = { aaaa: removal.v, bbbb: b.now() };
    expect(decodeSeen(encodeSeen(seen))).toEqual(seen);
    expect(encodeSeen({})).toBe("");
  });
});

describe("normalizeContentBoxes", () => {
  it("puts a box that had not seen a shift where the shift takes it", () => {
    const html = box("tb_1", 700, positionRecord(700, b.now(), {}));
    expect(yOf(normalizeContentBoxes(html, [removal]), "tb_1")).toBe(500);
  });

  it("never replays a box without a record (old clients, boxes written before)", () => {
    const html = box("tb_1", 700, null);
    expect(normalizeContentBoxes(html, [removal])).toBe(html);
  });

  it("returns the same string when nothing moves, and a note without boxes byte for byte", () => {
    const seen = { aaaa: removal.v };
    const html = box("tb_1", 700, positionRecord(700, b.now(), seen));
    expect(normalizeContentBoxes(html, [removal])).toBe(html);
    const plain = "<p>no boxes, <b>kept</b> exactly</p>";
    expect(normalizeContentBoxes(plain, [removal])).toBe(plain);
  });

  it("is the same when run again", () => {
    const once = normalizeContentBoxes(box("tb_1", 700, positionRecord(700, b.now(), {})), [
      removal,
    ]);
    expect(normalizeContentBoxes(once, [removal])).toBe(once);
  });
});

describe("the text merge with box records (spike S3, S4 on the real merge)", () => {
  const merge = (base, l, r, opts = {}) =>
    mergeContent(base, l, r, { localModified: 2, remoteModified: 1, ...opts });

  it("S4: a box created on another device during a removal stays on its page", () => {
    const base = "<p>main</p>";
    const onA = base; // a removed the page; it did not know the box
    const onB = `${base}${box("tb_b", 620, positionRecord(620, b.now(), {}))}`; // page 3, offset 120
    for (const [l, r] of [
      [onA, onB],
      [onB, onA],
    ]) {
      const merged = normalizeContentBoxes(merge(base, l, r), [removal]);
      expect(yOf(merged, "tb_b")).toBe(420);
    }
  });

  it("a replay is not an edit: a box another device deleted stays deleted", () => {
    const set = positionRecord(700, b.now(), {});
    const base = `<p>main</p>${box("tb_1", 700, set)}`;
    const replayed = `<p>main</p>${box("tb_1", 500, set)}`; // only the replay moved it
    const deleted = "<p>main</p>";
    for (const [l, r] of [
      [replayed, deleted],
      [deleted, replayed],
    ]) {
      expect(parseContent(merge(base, l, r)).boxes).toHaveLength(0);
    }
  });

  it("a later move by hand wins over a page operation's move, even when the other note is newer", () => {
    const base = `<p>main</p>${box("tb_1", 700, positionRecord(700, b.now(), {}))}`;
    // a's page operation moved the box up (set having seen the removal) ...
    const byPlanner = `<p>main</p>${box("tb_1", 500, positionRecord(500, a.now(), { aaaa: removal.v }))}`;
    // ... b, not knowing, moved it by hand later: page 4, offset 50 in its layout
    const byHand = `<p>main</p>${box("tb_1", 850, positionRecord(850, b.now(), {}))}`;
    for (const [l, r, aNewer] of [
      [byPlanner, byHand, true],
      [byHand, byPlanner, false],
    ]) {
      const merged = merge(base, l, r, aNewer ? {} : { localModified: 1, remoteModified: 2 });
      expect(yOf(normalizeContentBoxes(merged, [removal]), "tb_1")).toBe(650);
    }
  });

  it("S3: a page operation's move merges with an edit of the box's text and of the text around it", () => {
    const set = positionRecord(700, b.now(), {});
    const base = `<p>main</p>${box("tb_1", 700, set, "<p>one</p><p>two</p>")}`;
    const moved = `<p>main</p>${box("tb_1", 500, positionRecord(500, a.now(), { aaaa: removal.v }), "<p>one</p><p>two</p>")}`;
    const typed = `<p>main, more</p>${box("tb_1", 700, set, "<p>one</p><p>two, more</p>")}`;
    for (const [l, r] of [
      [moved, typed],
      [typed, moved],
    ]) {
      const merged = normalizeContentBoxes(merge(base, l, r), [removal]);
      expect(yOf(merged, "tb_1")).toBe(500);
      expect(merged).toContain("main, more");
      expect(merged).toContain("two, more");
      expect(merged).not.toContain("merge-hint");
    }
  });

  it("identifies a position by where and when it was set", () => {
    const record = positionRecord(700, "S1", {});
    expect(positionKey({ y: 700, ...record })).toBe(positionKey({ y: 500, ...record }));
    expect(positionKey({ y: 700 })).not.toBe(positionKey({ y: 500 }));
  });
});
