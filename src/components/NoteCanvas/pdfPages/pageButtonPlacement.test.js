import { describe, expect, it } from "vitest";
import {
  BUTTON_MARGIN,
  BUTTON_SIZE,
  pageButtonPosition,
  pageInView,
} from "./pageButtonPlacement.js";

const PAGES = [
  { x: 0, y: 0, width: 1200, height: 1700 },
  { x: 0, y: 1700, width: 1200, height: 900 },
  { x: 0, y: 2600, width: 1200, height: 1700 },
];

// Desktop: the 1200 px content at zoom 1 in a 1400 px viewport (centred); phone:
// zoom 0.33 in a 400 px viewport
const desktop = (scrollTop, extra = {}) => ({
  scrollLeft: 0,
  scrollTop,
  zoom: 1,
  offsetX: 100,
  width: 1400,
  height: 900,
  ...extra,
});
const phone = (scrollTop, extra = {}) => ({
  scrollLeft: 0,
  scrollTop,
  zoom: 1 / 3,
  offsetX: 0,
  width: 400,
  height: 800,
  ...extra,
});

const box = (pos) => ({
  left: pos.left,
  top: pos.top,
  right: pos.left + BUTTON_SIZE,
  bottom: pos.top + BUTTON_SIZE,
});
const overlaps = (a, b) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

describe("pageInView", () => {
  it("is the page holding the line a third down the viewport", () => {
    expect(pageInView(PAGES, 0, 900)).toBe(PAGES[0]);
    expect(pageInView(PAGES, 1500, 900)).toBe(PAGES[1]); // line at 1800
    expect(pageInView(PAGES, 2400, 900)).toBe(PAGES[2]); // line at 2700
  });

  it("is the nearest page when the line is below the last one", () => {
    expect(pageInView(PAGES, 9000, 900)).toBe(PAGES[2]);
    expect(pageInView([], 0, 900)).toBeNull();
  });

  it("is the nearer page when the line falls in a gap, and the first above it", () => {
    const gapped = [
      { y: 100, height: 100 },
      { y: 300, height: 100 },
      { y: 600, height: 100 },
    ];
    expect(pageInView(gapped, 0, 30)).toBe(gapped[0]); // line at 10, above all
    expect(pageInView(gapped, 210, 30)).toBe(gapped[0]); // 220: nearer the first
    expect(pageInView(gapped, 270, 30)).toBe(gapped[1]); // 280: nearer the second
    expect(pageInView(gapped, 480, 30)).toBe(gapped[1]); // 490: 90 vs 110
    expect(pageInView(gapped, 600, 30)).toBe(gapped[2]); // on its top edge
  });

  it("finds the page among hundreds the same as a scan would", () => {
    const many = Array.from({ length: 400 }, (_, i) => ({ y: i * 1700, height: 1700 }));
    for (const top of [0, 1699, 1700, 340_000, 679_999, 700_000]) {
      const line = top + 300 / 3;
      const scan =
        many.find((p) => line >= p.y && line < p.y + p.height) ?? many.at(line < 0 ? 0 : -1);
      expect(pageInView(many, top, 300)).toBe(scan);
    }
  });
});

describe("pageButtonPosition", () => {
  it("sits in the page's top-right corner, 10 px in", () => {
    const pos = pageButtonPosition(PAGES[0], desktop(0));
    expect(pos).toEqual({ left: 100 + 1200 - BUTTON_MARGIN - BUTTON_SIZE, top: BUTTON_MARGIN });
  });

  it("sticks to the viewport's top while the page's top is scrolled away", () => {
    expect(pageButtonPosition(PAGES[0], desktop(800)).top).toBe(BUTTON_MARGIN);
  });

  it("slides away with the page's bottom edge", () => {
    // Page 1 ends 100 px below the viewport's top: room enough, still at the top
    expect(pageButtonPosition(PAGES[0], desktop(1600)).top).toBe(BUTTON_MARGIN);
    // Ends 40 px below it: the button rides up with the edge, partly out of view
    expect(pageButtonPosition(PAGES[0], desktop(1660)).top).toBe(40 - BUTTON_MARGIN - BUTTON_SIZE);
    // Gone with the page
    expect(pageButtonPosition(PAGES[0], desktop(1700))).toBeNull();
  });

  it("shows none on a page too short for it on screen, not above the page", () => {
    // Shorter on screen than the button with its margins (60 px)
    const strip = { x: 0, y: 200, width: 1200, height: 50 };
    expect(pageButtonPosition(strip, desktop(0))).toBeNull();
    // Just tall enough: inside the page
    const low = { ...strip, height: 70 };
    const pos = pageButtonPosition(low, desktop(0));
    expect(pos.top).toBeGreaterThanOrEqual(200);
    expect(pos.top + BUTTON_SIZE).toBeLessThanOrEqual(270);
  });

  it("stays inside a phone viewport narrower than the page", () => {
    const zoomedIn = phone(0, { zoom: 1 });
    const pos = pageButtonPosition(PAGES[0], zoomedIn);
    expect(pos.left + BUTTON_SIZE).toBeLessThanOrEqual(400 - BUTTON_MARGIN);
  });

  // The controls the canvas floats over the page (DESIGN §5.1), in screen px
  const navigatorToggle = (view) => ({
    left: view.width - 16 - 40,
    top: 12,
    right: view.width - 16,
    bottom: 52,
  });
  const soundTrigger = (view) => ({
    left: view.width - 64 - 40,
    top: 12,
    right: view.width - 64,
    bottom: 52,
  });
  const fullscreenExit = (view) => ({
    left: view.width - 60,
    top: view.height - 60,
    right: view.width - 12,
    bottom: view.height - 12,
  });
  const shareBanner = (view) => ({
    left: view.width / 2 - 150,
    top: 8,
    right: view.width / 2 + 150,
    bottom: 48,
  });

  for (const [name, make] of [
    ["desktop", desktop],
    ["phone", phone],
    ["phone zoomed in", (s) => phone(s, { zoom: 1 })],
    ["desktop zoomed out", (s) => desktop(s, { zoom: 0.5, offsetX: 400 })],
  ]) {
    it(`never covers another control (${name}), at any scroll position`, () => {
      for (let scroll = 0; scroll < 4000; scroll += 37) {
        const view = make(scroll);
        const reserved = [
          navigatorToggle(view),
          soundTrigger(view),
          fullscreenExit(view),
          shareBanner(view),
        ];
        const page = pageInView(PAGES, scroll / view.zoom, view.height / view.zoom);
        const pos = pageButtonPosition(page, view, reserved);
        if (!pos) continue;
        for (const rect of reserved)
          expect(overlaps(box(pos), rect), `${name} ${scroll}`).toBe(false);
        expect(pos.left).toBeGreaterThanOrEqual(0);
        expect(pos.top + BUTTON_SIZE).toBeGreaterThan(0);
        expect(pos.left + BUTTON_SIZE).toBeLessThanOrEqual(view.width);
        expect(pos.top + BUTTON_SIZE).toBeLessThanOrEqual(view.height);
      }
    });
  }

  it("moves down below a control in its corner, and left beside it when that leaves no room", () => {
    const view = desktop(0);
    const corner = { left: 1240, top: 0, right: 1400, bottom: 60 };
    const pos = pageButtonPosition(PAGES[0], view, [corner]);
    expect(pos.top).toBe(60 + BUTTON_MARGIN);

    const tall = { left: 1240, top: 0, right: 1400, bottom: 900 };
    const beside = pageButtonPosition(PAGES[0], view, [tall]);
    expect(beside.left + BUTTON_SIZE).toBeLessThanOrEqual(1240);
  });
});
