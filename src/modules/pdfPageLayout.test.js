import { describe, expect, it } from "vitest";
import {
  LINE_ABOVE_BOUNDARY as B,
  pageIndexAt,
  pageIsEmpty,
  planPageLayout,
  replayShift,
} from "./pdfPageLayout.js";

// Four pages: p1 0..300, p2 300..500, p3 500..800, p4 800..1050
const PAGES = [
  { id: "p1", y: 0, height: 300 },
  { id: "p2", y: 300, height: 200 },
  { id: "p3", y: 500, height: 300 },
  { id: "p4", y: 800, height: 250 },
];
const list = (ids, extra = {}) =>
  ids.map((id) => PAGES.find((p) => p.id === id) ?? { id, height: extra[id] });
const at = (key, top) => ({ key, top });

/** Where content ends up on another device that only replays the records. */
const replayed = (plan, top) => plan.records.reduce((t, r) => replayShift(r, t), top);

describe("planPageLayout: removing pages", () => {
  it("moves the content below a removed page up by its height", () => {
    const plan = planPageLayout(PAGES, list(["p1", "p3", "p4"]), [
      at("onP1", 100),
      at("onP3", 600),
      at("onP4", 900),
      at("below", 1100),
    ]);
    expect(Object.fromEntries(plan.moves)).toEqual({
      onP1: 0,
      onP3: -200,
      onP4: -200,
      below: -200,
    });
    expect(plan.pageY.get("p3")).toBe(300);
    expect(plan.newEnd).toBe(850);
    expect(plan.removed).toEqual(["p2"]);
  });

  it("records one line shift per run, bottom run first, that the merge replays to the same places", () => {
    const content = [at("onP1", 100), at("onP3", 600), at("onP3top", 500), at("below", 1100)];
    const plan = planPageLayout(PAGES, list(["p1", "p3"]), content);
    expect(plan.records.map(({ kind, y, delta, pages }) => ({ kind, y, delta, pages }))).toEqual([
      { kind: "remove", y: 1050 - B, delta: -250, pages: ["p4"] },
      { kind: "remove", y: 500 - B, delta: -200, pages: ["p2"] },
    ]);
    // Another device that had not seen the change: same place by replay, except
    // what sits exactly on a line (moved here, hence stamped, never replayed)
    for (const { key, top } of content) {
      if (key === "onP3top") continue;
      expect(replayed(plan, top), key).toBe(top + plan.moves.get(key));
    }
  });

  it("removes a contiguous run with one record", () => {
    const plan = planPageLayout(PAGES, list(["p1", "p4"]), []);
    expect(plan.records).toEqual([
      { kind: "remove", y: 800 - B, delta: -500, pages: ["p2", "p3"] },
    ]);
  });

  it("rejects removing a page that holds content", () => {
    expect(() => planPageLayout(PAGES, list(["p1", "p3", "p4"]), [at("ink", 350)])).toThrow(
      /has content/,
    );
  });

  it("moves overflow below the last page with the end when every page goes", () => {
    const plan = planPageLayout(PAGES, [], [at("below", 1100)]);
    expect(plan.moves.get("below")).toBe(-1050);
    expect(replayed(plan, 1100)).toBe(50);
  });
});

describe("planPageLayout: inserting pages", () => {
  it("moves the pages below the insertion and their content down", () => {
    const plan = planPageLayout(
      PAGES,
      list(["p1", "n1", "n2", "p2", "p3", "p4"], { n1: 100, n2: 50 }),
      [at("onP1", 299), at("onP2", 300), at("below", 1060)],
    );
    expect(Object.fromEntries(plan.moves)).toEqual({ onP1: 0, onP2: 150, below: 150 });
    expect(plan.records).toEqual([{ kind: "insert", y: 300 - B, delta: 150, pages: ["n1", "n2"] }]);
    expect(plan.added).toEqual(["n1", "n2"]);
    expect(plan.pageY.get("n2")).toBe(400);
  });

  it("inserts at the start and at the end", () => {
    const start = planPageLayout(PAGES, list(["n", ...PAGES.map((p) => p.id)], { n: 80 }), [
      at("onP1", 0),
      at("above", -20),
    ]);
    expect(start.moves.get("onP1")).toBe(80);
    expect(start.moves.get("above")).toBe(0);

    const end = planPageLayout(PAGES, list([...PAGES.map((p) => p.id), "n"], { n: 80 }), [
      at("onP4", 1000),
      at("below", 1050),
    ]);
    expect(end.moves.get("onP4")).toBe(0);
    expect(end.moves.get("below")).toBe(80); // overflow stays attached to the end
    expect(end.records).toEqual([{ kind: "insert", y: 1050 - B, delta: 80, pages: ["n"] }]);
  });

  it("writes runs top first, each line in the coordinates the ones before leave", () => {
    const plan = planPageLayout(PAGES, list(["a", "p1", "p2", "b", "p3", "p4"], { a: 10, b: 20 }), [
      at("onP2", 400),
      at("onP3", 600),
    ]);
    expect(plan.records.map((r) => [r.y, r.delta])).toEqual([
      [0 - B, 10],
      [510 - B, 20],
    ]);
    expect(replayed(plan, 400)).toBe(410);
    expect(replayed(plan, 600)).toBe(630);
    expect(plan.moves.get("onP3")).toBe(30);
  });

  // A line on the boundary would leave content starting exactly there behind
  // wherever the merge replays it (below the line, strictly), page 1's top
  // (y = 0) included
  it("puts its lines just above the boundary: content starting on it moves with its page", () => {
    const start = planPageLayout(PAGES, list(["n", ...PAGES.map((p) => p.id)], { n: 80 }), [
      at("topOfP1", 0),
    ]);
    expect(start.moves.get("topOfP1")).toBe(80);
    expect(replayed(start, 0)).toBe(80);
    const removal = planPageLayout(PAGES, list(["p1", "p3", "p4"]), [at("topOfP3", 500)]);
    expect(removal.moves.get("topOfP3")).toBe(-200);
    expect(replayed(removal, 500)).toBe(300);
    // What ends just above the boundary stays
    expect(replayed(removal, 299)).toBe(299);
  });

  it("records nothing for a note's first pages: they go in under what is there", () => {
    const plan = planPageLayout([], [{ id: "n", height: 500 }], [at("ink", 100)]);
    expect(plan.moves.get("ink")).toBe(0);
    expect(plan.records).toEqual([]);
    expect(plan.touch.size).toBe(0);
  });
});

describe("planPageLayout: guards", () => {
  it("rejects a reorder (DESIGN D3)", () => {
    expect(() => planPageLayout(PAGES, list(["p2", "p1", "p3", "p4"]), [])).toThrow(/reordered/);
  });

  it("rejects a page listed twice and a kept page that changes its height", () => {
    expect(() => planPageLayout(PAGES, list(["p1", "p1"]), [])).toThrow(/twice/);
    expect(() =>
      planPageLayout(PAGES, [{ id: "p1", height: 10 }, ...list(["p2", "p3", "p4"])], []),
    ).toThrow(/height/);
  });

  it("leaves a page list without change as it is (a blank in place moves nothing)", () => {
    const plan = planPageLayout(PAGES, list(["p1", "p2", "p3", "p4"]), [at("ink", 600)]);
    expect(plan.moves.get("ink")).toBe(0);
    expect(plan.records).toEqual([]);
  });

  it("needs no stamp for content whose page ends where it was: the records agree (R5)", () => {
    // A removal and an insert above p3 that cancel out: the planner keeps the
    // ink on p3 in place, and replaying both records gives the same place
    const plan = planPageLayout(
      PAGES,
      [{ id: "n", height: 200 }, ...list(["p1", "p3", "p4"])],
      [at("onP3", 600), at("above", -5)],
    );
    // onP3: -200 (p2 gone) + 200 (n inserted) = 0, but replay gives the same: no touch
    expect(plan.moves.get("onP3")).toBe(0);
    expect(replayed(plan, 600)).toBe(600);
    expect(plan.touch.has("onP3")).toBe(false);
    expect(plan.touch.has("above")).toBe(false);
  });
});

describe("pageIndexAt", () => {
  it("finds the page holding a top, by its half-open range", () => {
    expect(pageIndexAt(PAGES, 0)).toBe(0);
    expect(pageIndexAt(PAGES, 299.9)).toBe(0);
    expect(pageIndexAt(PAGES, 300)).toBe(1);
    expect(pageIndexAt(PAGES, 1049)).toBe(3);
    expect(pageIndexAt(PAGES, 1050)).toBe(-1);
    expect(pageIndexAt(PAGES, -1)).toBe(-1);
  });
});

describe("pageIsEmpty (DESIGN §4)", () => {
  const p2 = PAGES[1]; // 300..500
  it("is empty when nothing overlaps the page", () => {
    expect(
      pageIsEmpty(p2, [
        { top: 0, bottom: 299 },
        { top: 500, bottom: 600 },
      ]),
    ).toBe(true);
  });

  it("counts anything that overlaps even partly, from above or from below", () => {
    expect(pageIsEmpty(p2, [{ top: 250, bottom: 310 }])).toBe(false);
    expect(pageIsEmpty(p2, [{ top: 490, bottom: 700 }])).toBe(false);
    expect(pageIsEmpty(p2, [{ top: 0, bottom: 2000 }])).toBe(false); // the main text across it
  });

  it("errs on the safe side at the top edge", () => {
    expect(pageIsEmpty(p2, [{ top: 200, bottom: 300 }])).toBe(false);
  });
});
