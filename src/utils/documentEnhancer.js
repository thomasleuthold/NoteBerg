/**
 * documentEnhancer.js - Pure JavaScript Document Color Flattening & Enhancement
 *
 * Ports the 3-stage document enhancement algorithm from makeacopy's Enhance.java:
 *   1. Per-block paper whitening (lifts shadowed/tinted paper to white while preserving photos)
 *   2. Ink black-point stretching and midtone darkening curve
 *   3. 7-tap binomial luma unsharp masking for crisp text edges
 *
 * Operates in-place on RGBA Uint8ClampedArray pixel buffers (ImageData.data) with
 * zero DOM or external dependencies.
 */

const BLOCKS = 40;
const MIN_BLOCK = 16;

/** Share of the brightest pixels of a block that count as its paper. */
const PAPER_SHARE = 0.25;

/** A block is paper when its paper luma reaches this share of the typical block. */
const PAPER_MIN = 0.7;

/** A uniform (flat) block counts as paper in shadow down to this share. */
const SHADOW_MIN = 0.3;

const FLAT = 6;

/** Paper is lifted slightly above white so that it clips to 255. */
const PAPER_LIFT = 1.05;

const MAX_GAIN = 3.0;
const BLACK_SHARE = 0.005;
const MAX_BLACK = 64;

/** How much mid tones are darkened towards the ink. */
const INK = 0.6;

const KERNEL = [1, 6, 15, 20, 15, 6, 1];
const KERNEL_HALF_SUM = 32;
const AMOUNT = 0.8;
const THRESHOLD = 3;

function luma(r, g, b) {
  return (77 * r + 150 * g + 29 * b) >> 8;
}

function clampFloat(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampInt(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Estimate paper RGB per block and lift paper to white across the image.
 * Skips fully transparent pixels (alpha === 0).
 *
 * @param {Uint8ClampedArray|Uint8Array} data
 * @param {number} width
 * @param {number} height
 */
function whitenPaper(data, width, height) {
  const size = Math.max(MIN_BLOCK, Math.ceil(Math.max(width, height) / BLOCKS));
  const bw = Math.ceil(width / size);
  const bh = Math.ceil(height / size);
  const numBlocks = bw * bh;

  const paperR = new Float32Array(numBlocks);
  const paperG = new Float32Array(numBlocks);
  const paperB = new Float32Array(numBlocks);
  const lumas = new Float32Array(numBlocks);
  const flat = new Uint8Array(numBlocks);
  const hasOpaque = new Uint8Array(numBlocks);
  const histogram = new Uint32Array(256);

  let opaqueBlockCount = 0;

  for (let by = 0; by < bh; by++) {
    const y0 = by * size;
    const y1 = Math.min(height, y0 + size);
    for (let bx = 0; bx < bw; bx++) {
      const x0 = bx * size;
      const x1 = Math.min(width, x0 + size);
      const idx = by * bw + bx;

      histogram.fill(0);
      let count = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++) {
          if (data[p + 3] !== 0) {
            histogram[luma(data[p], data[p + 1], data[p + 2])]++;
            count++;
          }
          p += 4;
        }
      }

      if (count === 0) {
        continue;
      }

      hasOpaque[idx] = 1;
      opaqueBlockCount++;

      let median = 0;
      let below = histogram[0];
      const halfCount = (count + 1) >>> 1;
      while (median < 255 && below < halfCount) {
        below += histogram[++median];
      }

      let cut = 255;
      let above = histogram[255];
      const paperTarget = count * PAPER_SHARE;
      while (cut > 0 && above < paperTarget) {
        above += histogram[--cut];
      }

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let k = 0;
      for (let y = y0; y < y1; y++) {
        let p = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++) {
          if (data[p + 3] !== 0) {
            const r = data[p];
            const g = data[p + 1];
            const b = data[p + 2];
            if (luma(r, g, b) >= cut) {
              sumR += r;
              sumG += g;
              sumB += b;
              k++;
            }
          }
          p += 4;
        }
      }

      const pr = k > 0 ? sumR / k : 0;
      const pg = k > 0 ? sumG / k : 0;
      const pb = k > 0 ? sumB / k : 0;
      paperR[idx] = pr;
      paperG[idx] = pg;
      paperB[idx] = pb;
      lumas[idx] = luma(Math.round(pr), Math.round(pg), Math.round(pb));
      flat[idx] = lumas[idx] - median <= FLAT ? 1 : 0;
    }
  }

  if (opaqueBlockCount === 0) return;

  const opaqueLumas = new Float32Array(opaqueBlockCount);
  let pos = 0;
  for (let i = 0; i < numBlocks; i++) {
    if (hasOpaque[i]) {
      opaqueLumas[pos++] = lumas[i];
    }
  }
  opaqueLumas.sort();
  const typical = opaqueLumas[opaqueBlockCount >>> 1];

  const valid = new Uint8Array(numBlocks);
  const paperFloor = typical * PAPER_MIN;
  const shadowFloor = typical * SHADOW_MIN;
  for (let i = 0; i < numBlocks; i++) {
    if (hasOpaque[i] && (lumas[i] >= paperFloor || (flat[i] && lumas[i] >= shadowFloor))) {
      valid[i] = 1;
    }
  }

  fillFromNeighbours(paperR, paperG, paperB, valid, bw, bh, typical);

  for (let pass = 0; pass < 2; pass++) {
    boxBlur(paperR, bw, bh);
    boxBlur(paperG, bw, bh);
    boxBlur(paperB, bw, bh);
  }

  const gainR = new Float32Array(numBlocks);
  const gainG = new Float32Array(numBlocks);
  const gainB = new Float32Array(numBlocks);
  const liftTarget = PAPER_LIFT * 255;
  for (let i = 0; i < numBlocks; i++) {
    gainR[i] = clampFloat(liftTarget / Math.max(1, paperR[i]), 1, MAX_GAIN);
    gainG[i] = clampFloat(liftTarget / Math.max(1, paperG[i]), 1, MAX_GAIN);
    gainB[i] = clampFloat(liftTarget / Math.max(1, paperB[i]), 1, MAX_GAIN);
  }

  const left = new Int32Array(width);
  const right = new Int32Array(width);
  const towards = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const fx = clampFloat((x + 0.5) / size - 0.5, 0, bw - 1);
    const lx = fx | 0;
    left[x] = lx;
    right[x] = Math.min(bw - 1, lx + 1);
    towards[x] = fx - lx;
  }

  const rowR = new Float32Array(bw);
  const rowG = new Float32Array(bw);
  const rowB = new Float32Array(bw);

  for (let y = 0; y < height; y++) {
    const fy = clampFloat((y + 0.5) / size - 0.5, 0, bh - 1);
    const ly = fy | 0;
    const top = ly * bw;
    const bottom = Math.min(bh - 1, ly + 1) * bw;
    const ty = fy - ly;

    gainRow(gainR, top, bottom, ty, rowR, bw);
    gainRow(gainG, top, bottom, ty, rowG, bw);
    gainRow(gainB, top, bottom, ty, rowB, bw);

    let p = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (data[p + 3] !== 0) {
        const a = left[x];
        const b = right[x];
        const t = towards[x];
        const gr = rowR[a] + (rowR[b] - rowR[a]) * t;
        const gg = rowG[a] + (rowG[b] - rowG[a]) * t;
        const gb = rowB[a] + (rowB[b] - rowB[a]) * t;
        data[p] = Math.min(255, (data[p] * gr + 0.5) | 0);
        data[p + 1] = Math.min(255, (data[p + 1] * gg + 0.5) | 0);
        data[p + 2] = Math.min(255, (data[p + 2] * gb + 0.5) | 0);
      }
      p += 4;
    }
  }
}

function fillFromNeighbours(paperR, paperG, paperB, valid, bw, bh, typical) {
  const numBlocks = bw * bh;
  let anyValid = false;
  let allValid = true;
  for (let i = 0; i < numBlocks; i++) {
    if (valid[i]) {
      anyValid = true;
    } else {
      allValid = false;
    }
  }

  if (!anyValid) {
    paperR.fill(typical);
    paperG.fill(typical);
    paperB.fill(typical);
    return;
  }

  if (allValid) return;

  const next = new Uint8Array(numBlocks);
  while (true) {
    next.set(valid);
    let remaining = 0;
    let changed = false;

    for (let i = 0; i < numBlocks; i++) {
      if (valid[i]) continue;
      remaining++;
      const x = i % bw;
      const y = (i / bw) | 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let k = 0;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= bh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= bw) continue;
          const nIdx = ny * bw + nx;
          if (!valid[nIdx]) continue;
          sumR += paperR[nIdx];
          sumG += paperG[nIdx];
          sumB += paperB[nIdx];
          k++;
        }
      }

      if (k > 0) {
        paperR[i] = sumR / k;
        paperG[i] = sumG / k;
        paperB[i] = sumB / k;
        next[i] = 1;
        changed = true;
      }
    }

    if (remaining === 0 || !changed) break;
    valid.set(next);
  }
}

function boxBlur(m, w, h) {
  const src = m.slice();
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      let k = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          sum += src[ny * w + nx];
          k++;
        }
      }
      m[y * w + x] = sum / k;
    }
  }
}

function gainRow(gains, top, bottom, ty, out, bw) {
  for (let bx = 0; bx < bw; bx++) {
    const tVal = gains[top + bx];
    out[bx] = tVal + (gains[bottom + bx] - tVal) * ty;
  }
}

/**
 * Stretch the darkest ink to black and deepen midtones.
 *
 * @param {Uint8ClampedArray|Uint8Array} data
 * @param {number} width
 * @param {number} height
 */
function blackenInk(data, width, height) {
  const n = width * height;
  const histogram = new Uint32Array(256);
  let opaqueCount = 0;

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (data[p + 3] === 0) continue;
    histogram[luma(data[p], data[p + 1], data[p + 2])]++;
    opaqueCount++;
  }

  if (opaqueCount === 0) return;

  let black = 0;
  let count = 0;
  const target = opaqueCount * BLACK_SHARE;
  while (black < 255 && count + histogram[black] <= target) {
    count += histogram[black++];
  }

  const ink = Math.min(black, MAX_BLACK);
  const denom = 255 - ink;
  const map = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const t = Math.max(0, v - ink) / denom;
    map[v] = clampByte(Math.round(255 * (t - INK * t * (1 - t) * (1 - t))));
  }

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (data[p + 3] === 0) continue;
    data[p] = map[data[p]];
    data[p + 1] = map[data[p + 1]];
    data[p + 2] = map[data[p + 2]];
  }
}

/**
 * 7-tap binomial unsharp masking on luma, applied uniformly to RGB.
 *
 * @param {Uint8ClampedArray|Uint8Array} data
 * @param {number} width
 * @param {number} height
 */
function sharpen(data, width, height) {
  const n = width * height;
  const lum = new Uint8Array(n);
  const tmp = new Uint8Array(n);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0, p = row * 4; x < width; x++, p += 4) {
      lum[row + x] = luma(data[p], data[p + 1], data[p + 2]);
    }
    for (let x = 0; x < width; x++) {
      tmp[row + x] = blurLine(lum, row, x, 1, width);
    }
  }

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const p = i * 4;
      if (data[p + 3] === 0) continue;
      const diff = lum[i] - blurLine(tmp, x, y, width, height);
      if (diff < THRESHOLD && diff > -THRESHOLD) continue;
      const d = Math.round(AMOUNT * diff);
      data[p] = clampByte(data[p] + d);
      data[p + 1] = clampByte(data[p + 1] + d);
      data[p + 2] = clampByte(data[p + 2] + d);
    }
  }
}

function blurLine(v, start, at, stride, count) {
  const c = start + at * stride;
  let s;
  if (at >= 3 && at < count - 3) {
    s =
      v[c - 3 * stride] +
      v[c + 3 * stride] +
      6 * (v[c - 2 * stride] + v[c + 2 * stride]) +
      15 * (v[c - stride] + v[c + stride]) +
      20 * v[c];
  } else {
    s = 0;
    for (let k = -3; k <= 3; k++) {
      s += KERNEL[k + 3] * v[start + clampInt(at + k, 0, count - 1) * stride];
    }
  }
  return (s + KERNEL_HALF_SUM) >> 6;
}

/**
 * Flatten lighting and enhance document readability in-place (whiten paper, blacken ink, sharpen).
 *
 * @param {Uint8ClampedArray|Uint8Array} data - RGBA pixel buffer (length >= width * height * 4)
 * @param {number} width - Image width in pixels
 * @param {number} height - Image height in pixels
 */
export function enhanceDocumentPixels(data, width, height) {
  if (!data || width <= 0 || height <= 0 || data.length < width * height * 4) return;
  whitenPaper(data, width, height);
  blackenInk(data, width, height);
  sharpen(data, width, height);
}

/**
 * Paper-whitening and ink-blackening stages without sharpening.
 *
 * @param {Uint8ClampedArray|Uint8Array} data - RGBA pixel buffer (length >= width * height * 4)
 * @param {number} width - Image width in pixels
 * @param {number} height - Image height in pixels
 */
export function flattenDocumentPixels(data, width, height) {
  if (!data || width <= 0 || height <= 0 || data.length < width * height * 4) return;
  whitenPaper(data, width, height);
  blackenInk(data, width, height);
}
