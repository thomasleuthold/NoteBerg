/**
 * Covers virtual page geometry.
 *
 * Recognition splits a note into page-aligned images using these bounds, so a
 * page that fails to cover the ink is not a layout nit: the strokes inside it
 * are dropped from the rendered image and the note comes back blank.
 */

import { describe, expect, it } from "vitest";
import {
  A4_HEIGHT_PT,
  A4_WIDTH_PT,
  detectFormat,
  fallbackPageSizePt,
  fitRectToPage,
  formatSizePt,
  pageHeight,
  pagesInRange,
} from "./pageGeometry.js";

/** The width NoteCanvas lays content out at. */
const WIDTH = 1200;
const H = pageHeight(WIDTH);

describe("pageHeight", () => {
  it("keeps A4's aspect ratio, so pages match the exported PDF", () => {
    expect(pageHeight(WIDTH) / WIDTH).toBeCloseTo(841.89 / 595.28, 5);
  });

  it("scales with content width", () => {
    expect(pageHeight(600)).toBeCloseTo(pageHeight(1200) / 2, 5);
  });
});

describe("pagesInRange", () => {
  it("returns the single page a short note sits on", () => {
    expect(pagesInRange(0, 100, WIDTH)).toEqual([{ index: 0, top: 0, bottom: H }]);
  });

  it("returns every page a note spans", () => {
    const pages = pagesInRange(0, H * 2 + 10, WIDTH);
    expect(pages.map((p) => p.index)).toEqual([0, 1, 2]);
  });

  it("does not add a page for ink ending exactly on a boundary", () => {
    // Without the epsilon, a note ending flush with a page break would render an
    // extra blank image and spend a request transcribing nothing.
    expect(pagesInRange(0, H, WIDTH).map((p) => p.index)).toEqual([0]);
  });

  it("covers ink above the origin instead of clamping it away", () => {
    // Regression: content can end up at a negative Y — undoing an "insert space"
    // shift moves strokes up with no clamp. Clamping the first page at zero
    // excluded that ink from every image, so recognition rendered a blank page
    // and the model correctly reported no handwriting.
    const pages = pagesInRange(-200, -150, WIDTH);
    expect(pages).toHaveLength(1);
    expect(pages[0].top).toBeLessThan(-150);
    expect(pages[0].bottom).toBeGreaterThan(-150);
  });

  it("covers a note straddling the origin with pages on both sides", () => {
    const pages = pagesInRange(-200, 100, WIDTH);
    expect(pages.map((p) => p.index)).toEqual([-1, 0]);
    expect(pages[0].top).toBeLessThanOrEqual(-200);
    expect(pages.at(-1).bottom).toBeGreaterThanOrEqual(100);
  });

  it("returns nothing for an empty or inverted range", () => {
    expect(pagesInRange(100, 100, WIDTH)).toEqual([]);
    expect(pagesInRange(100, 50, WIDTH)).toEqual([]);
  });

  it("returns nothing when the content width is unusable", () => {
    expect(pagesInRange(0, 100, 0)).toEqual([]);
  });

  it("produces contiguous pages with no gap between them", () => {
    const pages = pagesInRange(0, H * 3, WIDTH);
    for (let i = 1; i < pages.length; i++) {
      expect(pages[i].top).toBeCloseTo(pages[i - 1].bottom, 6);
    }
  });
});

describe("page formats (pdf_pages_design.md §6, §8)", () => {
  it("gives each format its size in points, landscape turned", () => {
    expect(formatSizePt()).toEqual([595.28, 841.89]);
    expect(formatSizePt({ size: "letter" })).toEqual([612, 792]);
    expect(formatSizePt({ size: "a4", orientation: "landscape" })).toEqual([841.89, 595.28]);
    expect(formatSizePt({ size: "unknown", orientation: "sideways" })).toEqual([595.28, 841.89]);
  });

  it("makes a page as tall, for the content width, as the format's proportions", () => {
    expect(pageHeight(1200)).toBeCloseTo(1697.1, 0);
    expect(pageHeight(1200, { size: "letter" })).toBeCloseTo((1200 * 792) / 612, 6);
    expect(pageHeight(1200, { orientation: "landscape" })).toBeCloseTo((1200 * 595.28) / 841.89, 6);
  });

  it("splits a range into pages of the note's format", () => {
    const letter = pageHeight(1200, { size: "letter" });
    expect(pagesInRange(0, letter * 1.5, 1200, { size: "letter" }).map((p) => p.index)).toEqual([
      0, 1,
    ]);
    expect(pagesInRange(0, letter * 1.5, 1200, { size: "letter" })[1].top).toBeCloseTo(letter, 6);
  });

  it("recognises the format a page size is closest to", () => {
    expect(detectFormat([595, 842])).toEqual({ size: "a4", orientation: "portrait" });
    expect(detectFormat([792, 612])).toEqual({ size: "letter", orientation: "landscape" });
    expect(detectFormat([600, 780])).toEqual({ size: "letter", orientation: "portrait" });
  });
});

describe("fallbackPageSizePt (a page whose own size is unknown)", () => {
  it("is A4 wide with the item's proportions", () => {
    expect(fallbackPageSizePt({ width: 1200, height: 600 })).toEqual([
      A4_WIDTH_PT,
      A4_WIDTH_PT / 2,
    ]);
  });

  it("is A4 portrait without them", () => {
    expect(fallbackPageSizePt({ width: 0, height: 0 })).toEqual([A4_WIDTH_PT, A4_HEIGHT_PT]);
    expect(fallbackPageSizePt(undefined)).toEqual([A4_WIDTH_PT, A4_HEIGHT_PT]);
  });
});

describe("fitRectToPage", () => {
  function visualBounds(rect) {
    const rad = ((rect.rotation || 0) * Math.PI) / 180;
    const cosA = Math.abs(Math.cos(rad));
    const sinA = Math.abs(Math.sin(rad));
    const bboxW = rect.width * cosA + rect.height * sinA;
    const bboxH = rect.width * sinA + rect.height * cosA;
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    return {
      left: cx - bboxW / 2,
      right: cx + bboxW / 2,
      top: cy - bboxH / 2,
      bottom: cy + bboxH / 2,
      bboxW,
      bboxH,
    };
  }

  it("scales a landscape image to fill page width at (0, 0) of page 0", () => {
    const fitted = fitRectToPage({ x: 200, y: 150, width: 800, height: 400 }, WIDTH);
    expect(fitted.pageIndex).toBe(0);
    expect(fitted.x).toBeCloseTo(0, 6);
    expect(fitted.y).toBeCloseTo(0, 6);
    expect(fitted.width).toBeCloseTo(WIDTH, 6);
    expect(fitted.height).toBeCloseTo(600, 6);
    expect(fitted.rotation).toBe(0);
  });

  it("scales a tall portrait image to fill page height at (0, 0) while preserving aspect ratio", () => {
    const fitted = fitRectToPage({ x: 300, y: 100, width: 200, height: 600 }, WIDTH);
    expect(fitted.pageIndex).toBe(0);
    expect(fitted.x).toBeCloseTo(0, 6);
    expect(fitted.y).toBeCloseTo(0, 6);
    expect(fitted.height).toBeCloseTo(H, 6);
    expect(fitted.width).toBeCloseTo(H / 3, 6);
  });

  it("snaps to the virtual page with the largest overlap (earlier page wins ties)", () => {
    // 60% on page 0, 40% on page 1 -> snaps to page 0
    const mainlyPage0 = fitRectToPage({ x: 50, y: H - 60, width: 400, height: 100 }, WIDTH);
    expect(mainlyPage0.pageIndex).toBe(0);
    expect(mainlyPage0.y).toBeCloseTo(0, 6);

    // 30% on page 0, 70% on page 1 -> snaps to page 1
    const mainlyPage1 = fitRectToPage({ x: 50, y: H - 30, width: 400, height: 100 }, WIDTH);
    expect(mainlyPage1.pageIndex).toBe(1);
    expect(mainlyPage1.y).toBeCloseTo(H, 6);

    // Exact 50/50 split -> earlier page (page 0) wins
    const tie = fitRectToPage({ x: 50, y: H - 50, width: 400, height: 100 }, WIDTH);
    expect(tie.pageIndex).toBe(0);
  });

  it("preserves 90° rotation and aligns visual bounding box to (0, pageTop)", () => {
    // Unrotated 600x300 (2:1) rotated 90° has visual bbox 300x600 (1:2, taller than A4)
    const fitted = fitRectToPage(
      { x: 100, y: H + 200, width: 600, height: 300, rotation: 90 },
      WIDTH,
    );
    expect(fitted.pageIndex).toBe(1);
    expect(fitted.rotation).toBe(90);

    const bounds = visualBounds(fitted);
    expect(bounds.left).toBeCloseTo(0, 5);
    expect(bounds.top).toBeCloseTo(H, 5);
    expect(bounds.bboxH).toBeCloseTo(H, 5);
    expect(bounds.bboxW).toBeCloseTo(H / 2, 5);
    expect(fitted.width / fitted.height).toBeCloseTo(2, 5);
  });

  it("preserves arbitrary 45° rotation and fits visual bbox inside page bounds without overflow", () => {
    const fitted = fitRectToPage({ x: 80, y: 120, width: 400, height: 200, rotation: 45 }, WIDTH);
    expect(fitted.pageIndex).toBe(0);
    expect(fitted.rotation).toBe(45);

    const bounds = visualBounds(fitted);
    expect(bounds.left).toBeCloseTo(0, 5);
    expect(bounds.top).toBeCloseTo(0, 5);
    expect(bounds.right).toBeLessThanOrEqual(WIDTH + 1e-6);
    expect(bounds.bottom).toBeLessThanOrEqual(H + 1e-6);
    // At least one dimension fills the page
    expect(Math.max(bounds.bboxW / WIDTH, bounds.bboxH / H)).toBeCloseTo(1, 5);
  });

  it("snaps an image above y=0 onto page 0", () => {
    const fitted = fitRectToPage({ x: 10, y: -300, width: 400, height: 200 }, WIDTH);
    expect(fitted.pageIndex).toBe(0);
    expect(fitted.y).toBeCloseTo(0, 6);
  });

  it("fits to the virtual page of the note's format", () => {
    const format = { size: "a4", orientation: "landscape" };
    const h = pageHeight(WIDTH, format);
    const fitted = fitRectToPage({ x: 0, y: h + 50, width: 300, height: 600 }, WIDTH, { format });
    expect(fitted.pageIndex).toBe(1);
    expect(fitted.y).toBeCloseTo(h, 6);
    expect(fitted.height).toBeCloseTo(h, 6);
  });

  it("fits to the note's own page under the image, or the nearest one", () => {
    const pageItems = [
      { y: 0, height: 1500 },
      { y: 1500, height: 800 },
    ];
    const image = { x: 0, y: 1600, width: 300, height: 600 };
    const fitted = fitRectToPage(image, WIDTH, { pageItems });
    expect(fitted).toMatchObject({ pageIndex: 1, y: 1500, height: 800, pageBottom: 2300 });
    expect(fitRectToPage({ ...image, y: 9000 }, WIDTH, { pageItems }).pageIndex).toBe(1);
  });

  it("returns null for invalid inputs", () => {
    expect(fitRectToPage(null, WIDTH)).toBeNull();
    expect(fitRectToPage({ x: 0, y: 0, width: 0, height: 100 }, WIDTH)).toBeNull();
    expect(fitRectToPage({ x: 0, y: 0, width: 100, height: -5 }, WIDTH)).toBeNull();
    expect(fitRectToPage({ x: 0, y: 0, width: 100, height: 100 }, 0)).toBeNull();
  });
});
