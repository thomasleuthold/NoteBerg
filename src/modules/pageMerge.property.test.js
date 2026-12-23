/**
 * src/modules/pageMerge.property.test.js
 * Page operations on several devices, merged (pdf_pages_design.md §9, R1, R8,
 * R10): random histories of devices drawing on pages, deleting pages,
 * inserting blank pages and undoing that, syncing through a server copy at
 * random moments. Once everyone has synced:
 *
 *  - every device shows the same note
 *  - the pages are back to back from the top: no overlap, no gap
 *  - every stroke is where its user put it: on its page, at its offset
 *
 * and no sync on the way leaves a device showing pages that overlap or leave
 * a gap. Scenarios: every page operation synced around (D13 while online),
 * offline editing on two devices with at most one page operation each
 * between syncs (realistic), the same beside a device on the released
 * version (mixed), and three devices changing pages freely (free: measured,
 * agreement required). Seeded, so a failure names the seed; PAGE_SEEDS runs
 * more of them.
 */

import { describe, expect, it } from "vitest";
import { canonical, mergeState } from "./__fixtures__/mergeReplicas.js";
import { layoutFaults, playPages, SCENARIOS } from "./__fixtures__/pageReplicas.js";

const SEEDS = Number(globalThis.process?.env?.PAGE_SEEDS ?? 120);

const BOX_SEEDS = Number(globalThis.process?.env?.PAGE_BOX_SEEDS ?? 20);

async function measure(scenario, seeds = SEEDS) {
  const totals = {
    histories: 0,
    disagree: 0,
    brokenLayout: 0,
    misplaced: 0,
    misplacedWithIntactLayout: 0,
    strokes: 0,
    boxes: 0,
    syncs: 0,
    syncsShowingBrokenLayout: 0,
    bad: [],
  };
  for (let seed = 1; seed <= seeds; seed++) {
    // A sync that leaves the device showing a broken layout, even for a while
    const r = await playPages(seed, SCENARIOS[scenario], {
      log: (_step, d, what) => {
        if (what !== "sync") return;
        totals.syncs++;
        if (layoutFaults(d.note).length > 0) totals.syncsShowingBrokenLayout++;
      },
    });
    totals.histories++;
    if (!r.agree) totals.disagree++;
    if (r.layout.length > 0) totals.brokenLayout++;
    totals.misplaced += r.misplaced.length;
    if (r.layout.length === 0) totals.misplacedWithIntactLayout += r.misplaced.length;
    if (r.released) {
      totals.releasedBrokenLayout =
        (totals.releasedBrokenLayout ?? 0) + (r.released.layout.length > 0 ? 1 : 0);
      totals.releasedMisplaced = (totals.releasedMisplaced ?? 0) + r.released.misplaced.length;
    }
    totals.strokes += r.strokes;
    totals.boxes += r.boxes;
    if (!r.agree || r.layout.length || r.misplaced.length) {
      totals.bad.push({ seed, layout: r.layout.slice(0, 2), misplaced: r.misplaced.slice(0, 2) });
    }
  }
  const { bad, ...counts } = totals;
  console.info(`[pageMerge] ${scenario}:`, JSON.stringify(counts));
  return totals;
}

describe("page operations on several devices, merged", { timeout: 300_000 }, () => {
  it("synced around each operation: devices agree, pages contiguous, content on its page", async () => {
    const t = await measure("syncedAround");
    expect(t.bad.slice(0, 3)).toEqual([]);
    expect(t.syncsShowingBrokenLayout).toBe(0);
  });

  it("offline on two devices, one page operation each between syncs: the same", async () => {
    const t = await measure("realistic");
    expect(t.bad.slice(0, 3)).toEqual([]);
    expect(t.syncsShowingBrokenLayout).toBe(0);
  });

  it("beside a device on the released version: the updated ones agree, pages contiguous", async () => {
    // The released device shows what its own merge makes (display only: it
    // leaves placed elements alone, so it writes nothing back that the others
    // would undo); a stroke it draws where it shows a page wrongly can land on
    // another page
    const t = await measure("mixed");
    expect(t.disagree).toBe(0);
    expect(t.brokenLayout).toBe(0);
    expect(t.releasedBrokenLayout).toBe(0);
  });

  // Text boxes follow the shifts by a record of their own (D11, boxShifts.js)
  // and merge in the text: the same requirements, on fewer histories
  it("with text boxes, synced around and offline on two devices: the same", async () => {
    for (const scenario of ["syncedAroundBoxes", "realisticBoxes"]) {
      const t = await measure(scenario, BOX_SEEDS);
      expect(t.boxes, scenario).toBeGreaterThan(BOX_SEEDS * 2);
      expect(t.bad.slice(0, 3), scenario).toEqual([]);
      expect(t.syncsShowingBrokenLayout, scenario).toBe(0);
    }
  });

  it("with text boxes, beside a device on the released version: the updated ones agree", async () => {
    // The released version keeps a box's y in whole px and drops its record:
    // its own boxes do not follow other devices' page operations (R9). Measured
    const t = await measure("mixedBoxes", BOX_SEEDS);
    expect(t.disagree).toBe(0);
    expect(t.brokenLayout).toBe(0);
  });

  it("every device changing pages between syncs: devices agree", async () => {
    // Measured (2026-11-21: 2 of 120 histories with a broken layout, 7 of 2449
    // strokes misplaced), not required: several page operations per device
    // between syncs, on three devices, is beyond what offline use does
    const t = await measure("free");
    expect(t.disagree).toBe(0);
  });

  // The laws of noteMerge.property.test.js, on versions with page operations
  // made concurrently (pages and content moved by converted shifts)
  it("merges commutatively, associatively and idempotently", async () => {
    let checked = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const { versions } = await playPages(seed, SCENARIOS.free, { collect: true });
      for (const [a, b, c] of versions) {
        const ab = mergeState(a, b);
        expect(canonical(ab), `seed ${seed}: commutative`).toEqual(canonical(mergeState(b, a)));
        expect(canonical(mergeState(ab, c)), `seed ${seed}: associative`).toEqual(
          canonical(mergeState(a, mergeState(b, c))),
        );
        expect(canonical(mergeState(ab, ab)), `seed ${seed}: idempotent`).toEqual(canonical(ab));
        expect(canonical(mergeState(ab, a)), `seed ${seed}: absorbs an input`).toEqual(
          canonical(ab),
        );
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(300);
  });
});
