/**
 * What page operations ask of the text layer (pdf_pages_design.md 4.1, D8): the
 * boxes with their tops and heights, the main text's extent, moving boxes each
 * by its own distance, and the shift records they carry. The real layer, in jsdom.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TextLayer } from "./TextLayer.js";

vi.mock("../../i18n/index.js", () => ({ t: (key) => key }));
vi.mock("../HelpOverlay.js", () => ({ startHelpTour: vi.fn() }));

const box = (id, x, y, w, inner, extra = "") =>
  `<div class="text-box" data-box-id="${id}" data-x="${x}" data-y="${y}" data-w="${w}"${extra}>${inner}</div>`;

const HTML =
  "<p>legacy main text</p>" +
  box("tb_a", 100, 100, 400, "<p>a</p>") +
  box("tb_b", 100, 500, 400, "<p>b</p>") +
  box("tb_c", 100, 900, 400, "<p>c</p>");

describe("the text layer for page operations", () => {
  let layer;
  let saved;

  const make = (html) => {
    const viewport = document.createElement("div");
    const scroller = document.createElement("div");
    document.body.append(viewport, scroller);
    saved = [];
    layer = new TextLayer(viewport, scroller, { onContentChange: (h) => saved.push(h) });
    layer.init(html);
  };

  beforeEach(() => {
    global.ResizeObserver = vi.fn(function ResizeObserverMock() {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    });
  });
  afterEach(() => {
    layer?.destroy();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  describe("layoutBoxes", () => {
    test("lists every box with its top, and leaves out the implicit main text", () => {
      make(HTML);
      const boxes = layer.layoutBoxes();
      expect(boxes.map((b) => [b.id, b.y])).toEqual([
        ["tb_a", 100],
        ["tb_b", 500],
        ["tb_c", 900],
      ]);
      for (const b of boxes) expect(b.height).toBeGreaterThanOrEqual(0);
    });

    test("has none for a note with only legacy main text", () => {
      make("<p>only text</p>");
      expect(layer.layoutBoxes()).toEqual([]);
    });
  });

  describe("shiftBoxes", () => {
    test("moves each box by its own distance and saves once", () => {
      make(HTML);
      saved.length = 0;
      layer.shiftBoxes(
        new Map([
          ["tb_a", 50],
          ["tb_c", -200],
        ]),
      );
      expect(layer.layoutBoxes().map((b) => [b.id, b.y])).toEqual([
        ["tb_a", 150],
        ["tb_b", 500],
        ["tb_c", 700],
      ]);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toBe(layer.getContent());
    });

    test("never moves a box above the top of the note", () => {
      make(HTML);
      layer.shiftBoxes(new Map([["tb_a", -5000]]));
      expect(layer.layoutBoxes()[0].y).toBe(0);
    });

    test("does not save when nothing moves (no box named, distance 0, unknown id)", () => {
      make(HTML);
      saved.length = 0;
      layer.shiftBoxes(new Map());
      layer.shiftBoxes(new Map([["tb_a", 0]]));
      layer.shiftBoxes(new Map([["nope", 100]]));
      expect(saved).toEqual([]);
      expect(layer.getContent()).toBe(HTML);
    });

    test("leaves the legacy main text where it is", () => {
      make(HTML);
      layer.shiftBoxes(new Map([["tb_a", 100]]));
      expect(layer.getContent().startsWith("<p>legacy main text</p>")).toBe(true);
    });
  });

  describe("setBoxRecords", () => {
    test("writes a box's shift record with its content", () => {
      make(HTML);
      layer.setBoxRecords(new Map([["tb_b", { y0: 500, at: "3.dev", seen: "1.dev 2.dev" }]]));
      const content = layer.getContent();
      expect(content).toContain(
        box(
          "tb_b",
          100,
          500,
          400,
          "<p>b</p>",
          ' data-y0="500" data-at="3.dev" data-seen="1.dev 2.dev"',
        ),
      );
      // The other boxes have none
      expect(content).toContain(box("tb_a", 100, 100, 400, "<p>a</p>"));
    });

    test("ignores a record for a box that is not there", () => {
      make(HTML);
      layer.setBoxRecords(new Map([["gone", { y0: 1, at: "a", seen: "b" }]]));
      expect(layer.getContent()).toBe(HTML);
    });

    test("keeps a record through a move", () => {
      make(HTML);
      layer.setBoxRecords(new Map([["tb_a", { y0: 100, at: "3.dev", seen: "3.dev" }]]));
      layer.shiftBoxes(new Map([["tb_a", 40]]));
      expect(layer.getContent()).toContain('data-y="140"');
      expect(layer.getContent()).toContain('data-at="3.dev"');
    });
  });

  describe("mainTextExtent", () => {
    /** The main text's lines at a height set by the test (jsdom has no layout). */
    const showLines = (bottom) => {
      Range.prototype.getClientRects = () => [{ left: 0, right: 300, top: 0, bottom }];
    };
    afterEach(() => {
      Range.prototype.getClientRects = undefined;
    });

    test("is nothing when the main text shows nothing", () => {
      make(box("tb_a", 100, 100, 400, "<p>a</p>"));
      expect(layer.mainTextExtent()).toBeNull();
    });

    test("is measured now, not at the last frame, after the text changed", () => {
      make("<p>a line</p>");
      showLines(200);
      const first = layer.mainTextExtent();
      expect(first.bottom).toBeGreaterThanOrEqual(200);
      // The text grows; no frame runs in between
      showLines(600);
      const second = layer.mainTextExtent();
      expect(second.bottom).toBeGreaterThan(first.bottom);
      expect(second.top).toBe(first.top);
    });
  });
});
