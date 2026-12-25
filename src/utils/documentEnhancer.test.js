/**
 * src/utils/documentEnhancer.test.js
 * Unit tests for enhanceDocumentPixels / flattenDocumentPixels,
 * ported from makeacopy's EnhanceTest.java plus RGBA alpha-preservation checks.
 */

import { describe, expect, it } from "vitest";
import { enhanceDocumentPixels, flattenDocumentPixels } from "./documentEnhancer.js";

function rgba(r, g, b, a = 255) {
  return [r, g, b, a];
}

function lumaAt(data, x, y, width) {
  const p = (y * width + x) * 4;
  return (77 * data[p] + 150 * data[p + 1] + 29 * data[p + 2]) >> 8;
}

function makeBuffer(w, h, fn) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a = 255] = fn(x, y);
      const p = (y * w + x) * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = a;
    }
  }
  return data;
}

/** Two-pixel ink stripes every 16 columns on paper whose level depends on x. */
function makePage(w, h, paperFn, ink) {
  return makeBuffer(w, h, (x, y) => {
    const v = x % 16 === 7 || x % 16 === 8 ? ink : paperFn(x, y);
    return rgba(v, v, v);
  });
}

/** Deterministic PRNG matching java.util.Random's LCG range behavior for reproducible tests. */
function createRng(seed) {
  let s = seed >>> 0;
  return (bound) => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s % bound;
  };
}

describe("documentEnhancer", () => {
  it("turns paper white and ink black", () => {
    const w = 64;
    const h = 64;
    const data = makePage(w, h, () => 200, 60);

    enhanceDocumentPixels(data, w, h);

    expect(lumaAt(data, 2, 30, w)).toBe(255);
    expect(lumaAt(data, 23, 30, w)).toBeLessThan(20);
  });

  it("evens out lighting falloff across the page", () => {
    const w = 320;
    const h = 160;
    const data = makePage(w, h, (x) => 150 + Math.floor((80 * x) / w), 40);

    enhanceDocumentPixels(data, w, h);

    for (const x of [3, 100, 202, 315]) {
      expect(lumaAt(data, x, 80, w)).toBeGreaterThanOrEqual(242);
    }
    expect(lumaAt(data, 7, 80, w)).toBeLessThan(40);
  });

  it("neutralizes a color cast on the paper", () => {
    const w = 64;
    const h = 64;
    const data = makeBuffer(w, h, (x) =>
      x % 16 === 7 || x % 16 === 8 ? rgba(30, 30, 40) : rgba(225, 230, 250),
    );

    enhanceDocumentPixels(data, w, h);

    const p = (30 * w + 3) * 4;
    expect(data[p]).toBeGreaterThanOrEqual(250);
    expect(data[p + 1]).toBeGreaterThanOrEqual(250);
    expect(data[p + 2]).toBeGreaterThanOrEqual(250);
  });

  it("preserves a picture on the page without washing it out", () => {
    const w = 320;
    const h = 320;
    const nextInt = createRng(1);
    const data = makeBuffer(w, h, (x, y) => {
      if (x >= 96 && x < 224 && y >= 96 && y < 224) {
        const v = 30 + nextInt(80);
        return rgba(v, v, v);
      }
      return rgba(215, 215, 215);
    });

    const before = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        before[y * w + x] = lumaAt(data, x, y, w);
      }
    }

    enhanceDocumentPixels(data, w, h);

    let sumAfter = 0;
    let sumBefore = 0;
    const levels = new Set();
    let n = 0;
    for (let y = 110; y < 210; y++) {
      for (let x = 110; x < 210; x++) {
        const lum = lumaAt(data, x, y, w);
        sumAfter += lum;
        sumBefore += before[y * w + x];
        levels.add(lum);
        n++;
      }
    }

    expect(sumBefore / n).toBeLessThan(100);
    expect(sumAfter / n).toBeLessThan(100);
    expect(levels.size).toBeGreaterThan(40);
    expect(lumaAt(data, 20, 20, w)).toBe(255);
  });

  it("turns a hard shadow over text into white paper while keeping ink dark", () => {
    const w = 320;
    const h = 320;
    const data = makeBuffer(w, h, (x) => {
      const shade = x < 128 ? 0.5 : 1.0;
      const base = x % 16 === 7 || x % 16 === 8 ? 40 : 220;
      const v = Math.floor(base * shade);
      return rgba(v, v, v);
    });

    enhanceDocumentPixels(data, w, h);

    for (const x of [20, 60, 100, 202, 300]) {
      expect(lumaAt(data, x, 160, w)).toBeGreaterThanOrEqual(240);
    }
    expect(lumaAt(data, 23, 160, w)).toBeLessThan(40);
  });

  it("keeps a thick black bar black", () => {
    const w = 320;
    const h = 320;
    const data = makeBuffer(w, h, (_x, y) => {
      const v = y >= 140 && y < 180 ? 25 : 215;
      return rgba(v, v, v);
    });

    enhanceDocumentPixels(data, w, h);

    expect(lumaAt(data, 160, 160, w)).toBeLessThan(20);
    expect(lumaAt(data, 160, 40, w)).toBe(255);
  });

  it("sharpens a soft stroke profile", () => {
    const w = 64;
    const h = 64;
    const profile = [230, 190, 140, 110, 140, 190, 230];
    const data = makeBuffer(w, h, (x) => {
      const v = x >= 29 && x <= 35 ? profile[x - 29] : 230;
      return rgba(v, v, v);
    });

    enhanceDocumentPixels(data, w, h);

    const core = lumaAt(data, 32, 30, w);
    const flank = lumaAt(data, 34, 30, w);
    expect(core).toBeLessThan(50);
    expect(flank - core).toBeGreaterThan((3 * (190 - 110) * 255) / 230 / 2);
    expect(lumaAt(data, 10, 30, w)).toBe(255);
  });

  it("preserves hue of colored ink", () => {
    const w = 20;
    const h = 20;
    const data = makeBuffer(w, h, (_x, y) => (y < 10 ? rgba(180, 40, 40) : rgba(230, 230, 230)));

    enhanceDocumentPixels(data, w, h);

    const p = (2 * w + 5) * 4;
    const r = data[p];
    const g = data[p + 1];
    const b = data[p + 2];
    expect(g).toBe(b);
    expect(r).toBeGreaterThan(g + 100);

    const p2 = (3 * w + 15) * 4;
    expect([data[p], data[p + 1], data[p + 2], data[p + 3]]).toEqual([
      data[p2],
      data[p2 + 1],
      data[p2 + 2],
      data[p2 + 3],
    ]);
  });

  it("handles empty, zero-size, uniform, black, and transparent buffers safely", () => {
    expect(() => enhanceDocumentPixels(null, 10, 10)).not.toThrow();
    expect(() => enhanceDocumentPixels(new Uint8ClampedArray(0), 0, 0)).not.toThrow();
    expect(() => flattenDocumentPixels(new Uint8ClampedArray(12), 2, 2)).not.toThrow();

    // Uniform gray stays uniform
    const uniform = makeBuffer(4, 4, () => rgba(128, 128, 128));
    enhanceDocumentPixels(uniform, 4, 4);
    const first = [uniform[0], uniform[1], uniform[2], uniform[3]];
    for (let i = 0; i < uniform.length; i += 4) {
      expect([uniform[i], uniform[i + 1], uniform[i + 2], uniform[i + 3]]).toEqual(first);
    }

    // Pure black stays pure black
    const black = makeBuffer(8, 8, () => rgba(0, 0, 0));
    enhanceDocumentPixels(black, 8, 8);
    expect(black[0]).toBe(0);
    expect(black[1]).toBe(0);
    expect(black[2]).toBe(0);

    // Transparent pixels (alpha = 0) are untouched while opaque pixels are enhanced
    const mixed = makeBuffer(32, 32, (x) =>
      x < 4 ? rgba(42, 77, 99, 0) : rgba(210, 210, 210, 255),
    );
    enhanceDocumentPixels(mixed, 32, 32);
    expect([mixed[0], mixed[1], mixed[2], mixed[3]]).toEqual([42, 77, 99, 0]);
    expect(lumaAt(mixed, 16, 16, 32)).toBe(255);
  });
});
