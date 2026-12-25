/**
 * Note Rendering Utilities
 * Shared rendering functions for notes (strokes, background, text)
 * Used by both the editor and preview components
 */

import { getTheme } from "../modules/theme.js";
import { BACKGROUND_SPACING, isGridBackground } from "./backgroundGrid.js";
import "../styles/textBoxes.css";
import { hasStaticTextBoxes, renderStaticTextBoxes } from "./textBoxesDom.js";

export const MARKER_ALPHA = 0.3;

/**
 * Get color palette for current theme (15 colors)
 * @param {string} [themeOverride] - Use this theme instead of the live app theme
 *   (e.g. "light" for PDF export, which always renders on a white page)
 * @returns {string[]} Array of color hex values
 */
export function getThemePalette(themeOverride) {
  const theme = themeOverride || getTheme();

  if (theme === "dark" || theme === "tva") {
    // Dark / TVA theme: white (or amber phosphor in TVA) first, then colors visible on dark backgrounds
    return [
      theme === "tva" ? "#ff9e22" : "#ffffff",
      "#ff7272",
      "#7cb7ff",
      "#38ffb6",
      "#ffec46",
      theme === "tva" ? "#fff3db" : "#fc9e51",
      "#b39bfc",
      "#f472b6",
      "#2dd4bf",
      "#a3e635",
      "#e879f9",
      "#38bdf8",
      "#facc15",
      "#9ca3af",
      "#fcb58c",
    ];
  }

  // Light theme (default): black first, then colors visible on light backgrounds
  return [
    "#000000",
    "#ef4444",
    "#3b82f6",
    "#10b981",
    "#f59e0b",
    "#8b5cf6",
    "#f97316",
    "#ec4899",
    "#14b8a6",
    "#84cc16",
    "#d946ef",
    "#0ea5e9",
    "#eab308",
    "#6b7280",
    "#78350f",
  ];
}

/**
 * Get color palette for marker pens (pale/bright colors)
 * @param {string} [themeOverride] - Use this theme instead of the live app theme
 *   (e.g. "light" for PDF export, which always renders on a white page)
 * @returns {string[]} Array of color hex values
 */
export function getMarkerPalette(themeOverride) {
  const theme = themeOverride || getTheme();

  if (theme === "dark" || theme === "tva") {
    return [
      "#f8f0b0",
      "#c4f7d6",
      "#f7d4ad",
      "#cadff8",
      "#fcd4ea",
      "#ead8fd",
      "#fcdada",
      "#ffd06b",
      "#d8fdee",
      "#cccccc",
    ];
  }

  return [
    "#faeb79",
    "#9dfabd",
    "#f8ca94",
    "#a5caf7",
    "#fda3d6",
    "#d0a9fa",
    "#ff7b7b",
    "#e6af3a",
    "#affcdd",
    "#6e6e6e",
  ];
}

// Pressure -> width response.
//
// Styli rarely report the extremes: normal writing sits roughly in 0.15-0.85,
// so a linear map over the full 0-1 range wastes most of its span on pressures
// that never occur and leaves handwriting looking nearly uniform. The curve
// below widens the usable range and applies a gamma < 1, which expands the
// mid-range where writing actually varies.
const PRESSURE_MIN_SCALE = 0.35; // width multiplier at zero pressure
const PRESSURE_MAX_SCALE = 1.8; // width multiplier at full pressure
const PRESSURE_GAMMA = 0.75; // < 1 expands the mid-range

/**
 * Map a pressure sample to a stroke width.
 *
 * Shared by the live preview (CanvasRenderer.drawDirectStroke) and the final
 * render (drawStroke) so in-progress ink matches committed ink exactly.
 * @param {number} pressure - Pointer pressure, 0..1
 * @param {number} baseWidth - The pen's nominal width
 * @returns {number} Width in content units
 */
export function getPressureWidth(pressure, baseWidth) {
  const p = Math.min(1, Math.max(0, pressure ?? 0.5));
  const shaped = p ** PRESSURE_GAMMA;
  const scale = PRESSURE_MIN_SCALE + (PRESSURE_MAX_SCALE - PRESSURE_MIN_SCALE) * shaped;
  return Math.max(0.5, baseWidth * scale);
}

// Width change, relative to the pen's nominal width, that starts a new run.
const RUN_WIDTH_THRESHOLD = 0.08;

/**
 * Split a stroke into runs of curves that share one width.
 *
 * A stroke of n points has n-1 curves: curve i bends around point i, between
 * the midpoints to its neighbours, and the last one ends at the last point.
 * Each run covers the curves `from`..`to`, inclusive.
 *
 * Shared by the canvas and the PDF export, so both show the same ink.
 *
 * A path has one width, so every run is a draw call, and a full-quality buffer
 * repaint runs on every scroll pause over three viewports of strokes. Grouping
 * similar widths keeps that at O(pressure changes) rather than O(points)
 * (~3.3x fewer calls on a dense page), at the price of small width steps.
 * Widths are compared with the start of the run, not with the previous point:
 * a slow drift would otherwise never trip the threshold and end in one jump.
 *
 * @param {Object} stroke - Stroke with at least two points
 * @param {number} baseWidth - The pen's nominal width
 * @returns {Array<{width: number, from: number, to: number}>}
 */
export function getStrokeWidthRuns(stroke, baseWidth) {
  const p = stroke.pressure;
  const last = stroke.x.length - 1;

  // Markers are translucent: overlapping runs would show as darker spots.
  if (stroke.type === "marker" || p?.length !== stroke.x.length) {
    return [{ width: baseWidth, from: 1, to: last }];
  }
  if (last === 1) {
    return [{ width: getPressureWidth((p[0] + p[1]) / 2, baseWidth), from: 1, to: 1 }];
  }

  let run = { width: getPressureWidth(p[1], baseWidth), from: 1, to: last };
  const runs = [run];
  for (let i = 2; i < last; i++) {
    const width = getPressureWidth(p[i], baseWidth);
    if (Math.abs(width - run.width) > RUN_WIDTH_THRESHOLD * baseWidth) {
      run.to = i - 1;
      run = { width, from: i, to: last };
      runs.push(run);
    }
  }
  return runs;
}

/**
 * Draw a single stroke on a canvas context
 * @param {CanvasRenderingContext2D} ctx - Canvas context
 * @param {Object} stroke - Stroke data with x, y, width, color/colorIndex
 * @param {string[]|null} palette - Optional pen color palette (will use theme palette if not provided)
 * @param {boolean} isSelected - Whether the stroke is selected (for highlighting)
 * @param {boolean} fastMode - Skip pressure rendering for performance (use during scroll)
 * @param {string[]|null} markerPalette - Optional marker color palette (will use theme marker palette if not provided)
 */
export function drawStroke(
  ctx,
  stroke,
  palette = null,
  isSelected = false,
  fastMode = false,
  markerPalette = null,
) {
  if (!ctx || !stroke.x || stroke.x.length < 2) return;

  const isMarker = stroke.type === "marker";
  // Use marker palette if it's a marker, otherwise use provided palette or theme palette
  const colors = isMarker ? markerPalette || getMarkerPalette() : palette || getThemePalette();

  const baseWidth = stroke.width || 2;
  const color =
    stroke.colorIndex !== undefined ? colors[stroke.colorIndex] : stroke.color || colors[0];

  if (isSelected) {
    ctx.save();
    ctx.strokeStyle = "rgba(0, 100, 255, 0.7)"; // Highlight color
    ctx.lineWidth = baseWidth + 4; // Make it thicker
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    traceCurves(ctx, stroke, 1, stroke.x.length - 1);
    ctx.stroke();
    ctx.restore();
  }

  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = color;

  // Apply transparency for markers
  if (isMarker) {
    ctx.globalAlpha = MARKER_ALPHA;
  }

  const runs = fastMode
    ? [{ width: baseWidth, from: 1, to: stroke.x.length - 1 }]
    : getStrokeWidthRuns(stroke, baseWidth);
  for (const { width, from, to } of runs) {
    ctx.lineWidth = width;
    ctx.beginPath();
    traceCurves(ctx, stroke, from, to);
    ctx.stroke();
  }

  // Reset alpha
  if (isMarker) {
    ctx.globalAlpha = 1.0;
  }
}

/** Add a stroke's curves `from`..`to` (see getStrokeWidthRuns) to the current path. */
function traceCurves(ctx, { x, y }, from, to) {
  const last = x.length - 1;

  if (from === 1) ctx.moveTo(x[0], y[0]);
  else ctx.moveTo((x[from - 1] + x[from]) / 2, (y[from - 1] + y[from]) / 2);

  for (let i = from; i <= to; i++) {
    if (i < last) {
      ctx.quadraticCurveTo(x[i], y[i], (x[i] + x[i + 1]) / 2, (y[i] + y[i + 1]) / 2);
    } else {
      ctx.quadraticCurveTo(x[i - 1], y[i - 1], x[i], y[i]);
    }
  }
}

/**
 * Draw background pattern on a canvas
 * @param {CanvasRenderingContext2D} ctx - Canvas context
 * @param {string} backgroundType - Type of background (ruled-narrow, ruled-medium, ruled-wide, grid-small, grid-medium, grid-large, none)
 * @param {number} width - Canvas width
 * @param {number} height - Canvas height
 * @param {number} startY - Starting Y coordinate (for partial redraws)
 */
export function drawBackgroundPattern(ctx, backgroundType, width, height, startY = 0) {
  if (!ctx || backgroundType === "none") return;

  // Get pattern color from CSS variable
  let patternColor;
  if (backgroundType.startsWith("ruled")) {
    patternColor =
      getComputedStyle(document.documentElement).getPropertyValue("--pattern-rule-color").trim() ||
      "#e5e7eb";
  } else {
    patternColor =
      getComputedStyle(document.documentElement).getPropertyValue("--pattern-grid-color").trim() ||
      "#e5e7eb";
  }

  ctx.strokeStyle = patternColor;
  ctx.lineWidth = 1;
  ctx.beginPath();

  const spacing = BACKGROUND_SPACING[backgroundType];
  if (spacing) {
    // Horizontal lines (ruled and grid)
    for (
      let y = Math.max(spacing, Math.ceil(startY / spacing) * spacing);
      y < height;
      y += spacing
    ) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    // Vertical lines (grid only)
    if (isGridBackground(backgroundType)) {
      for (let x = spacing; x < width; x += spacing) {
        ctx.moveTo(x, startY);
        ctx.lineTo(x, height);
      }
    }
  }

  ctx.stroke();
}

/**
 * Calculate bounding box for strokes
 * @param {Array} strokes - Array of stroke objects
 * @returns {Object|null} Bounding box with minX, maxX, minY, maxY, width, height
 */
export function getStrokeBounds(strokes) {
  if (!strokes || strokes.length === 0) return null;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let hasPoints = false;

  // Widest half-width across all strokes — applied once to the final
  // combined bounds below, not per-stroke. Applying each stroke's `w` to the
  // running (already-combined) minX/maxX/minY/maxY, as a previous version of
  // this function did, compounds: stroke 2's padding widens bounds that
  // already include stroke 1's padding, and so on, so a note with many
  // strokes ended up with bounds many times larger than the actual ink
  // extent (confirmed empirically: 100 strokes produced a bounding box over
  // 2x too wide) — visible as large blank margins around rendered stroke
  // images (get_note's strokes_images/get_task_marker_image MCP formats,
  // and the overview Markers tab's mini stroke previews).
  let maxHalfWidth = 0;

  strokes.forEach((stroke) => {
    if (!stroke.x || stroke.x.length === 0) return;
    hasPoints = true;
    for (let i = 0; i < stroke.x.length; i++) {
      minX = Math.min(minX, stroke.x[i]);
      maxX = Math.max(maxX, stroke.x[i]);
      minY = Math.min(minY, stroke.y[i]);
      maxY = Math.max(maxY, stroke.y[i]);
    }
    maxHalfWidth = Math.max(maxHalfWidth, (stroke.width || 2) / 2);
  });

  if (!hasPoints) return null;
  minX -= maxHalfWidth;
  maxX += maxHalfWidth;
  minY -= maxHalfWidth;
  maxY += maxHalfWidth;
  return { minX, maxX, minY, maxY, width: maxX - minX, height: maxY - minY };
}

/**
 * Render note preview on a canvas
 * Renders background pattern and strokes at their actual positions, scaled to fit
 * Text is rendered separately as HTML overlay in the overview component
 *
 * @param {HTMLCanvasElement} canvas - Canvas element for the preview
 * @param {Object} note - Note data with strokes, background, content
 * @param {Object} options - Rendering options
 * @param {number} options.padding - Padding around content (default: 10)
 * @param {boolean} options.fullSize - Render at full editor size (800x600) without fitting (default: false)
 * @param {boolean} options.showTextIndicator - Unused (kept for compatibility)
 */
// Content coordinate space width — matches CanvasRenderer.maxContentWidth
const CONTENT_WIDTH = 1200;

export function renderNotePreview(canvas, note, options = {}) {
  const { padding = 10, fullSize = false } = options;

  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;

  const canvasWidth = fullSize ? 360 : rect.width;
  const canvasHeight = fullSize ? 500 : rect.height;

  canvas.width = canvasWidth * dpr;
  canvas.height = canvasHeight * dpr;

  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);

  // Fill solid background (prevents black on JPEG-encoded thumbnails)
  const theme = getTheme();
  ctx.fillStyle = theme === "tva" ? "#0d0800" : theme === "dark" ? "#1e1e2e" : "#ffffff";
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  if (fullSize) {
    // Render at content scale: 1200px content → canvasWidth px display
    const scale = canvasWidth / CONTENT_WIDTH;
    const contentHeight = canvasHeight / scale;

    if (note.background && note.background !== "none") {
      drawBackgroundPattern(ctx, note.background, CONTENT_WIDTH, contentHeight, 0);
    }

    if (note.strokes && note.strokes.length > 0) {
      const palette = getThemePalette();
      ctx.save();
      ctx.scale(scale, scale);
      note.strokes.forEach((stroke) => {
        if (!stroke._deleted && !stroke.isDeleted) drawStroke(ctx, stroke, palette);
      });
      ctx.restore();
    }
  } else {
    // Compact fit-to-bounds for small previews
    if (note.background && note.background !== "none") {
      drawBackgroundPattern(ctx, note.background, canvasWidth, canvasHeight);
    }

    if (note.strokes && note.strokes.length > 0) {
      const palette = getThemePalette();
      const bounds = getStrokeBounds(note.strokes);
      if (bounds) {
        const availableWidth = canvasWidth - padding * 2;
        const availableHeight = canvasHeight - padding * 2;
        const scaleX = availableWidth / Math.max(1, bounds.width);
        const scaleY = availableHeight / Math.max(1, bounds.height);
        const scale = Math.min(scaleX, scaleY);
        const offsetX = padding + (availableWidth - bounds.width * scale) / 2 - bounds.minX * scale;
        const offsetY =
          padding + (availableHeight - bounds.height * scale) / 2 - bounds.minY * scale;

        ctx.save();
        ctx.translate(offsetX, offsetY);
        ctx.scale(scale, scale);
        note.strokes.forEach((stroke) => {
          if (!stroke._deleted && !stroke.isDeleted) drawStroke(ctx, stroke, palette);
        });
        ctx.restore();
      }
    }
  }
}

/**
 * Walk a laid-out text editor element and return draw commands for the thumbnail canvas.
 * Requires editorElement to be in the DOM and visible.
 */
function snapshotTextLayout(editorElement, thumbWidth, thumbHeight, dpr) {
  const maxContentWidth = 1200;
  const thumbScale = thumbWidth / maxContentWidth;
  const contentHeight = thumbHeight / thumbScale;
  const editorZoom = 1.0; // overview always renders at zoom=1
  const draws = [];

  try {
    const editorRect = editorElement.getBoundingClientRect();
    if (editorRect.width === 0 && editorRect.height === 0) return draws;

    const walker = document.createTreeWalker(editorElement, NodeFilter.SHOW_TEXT);
    const range = document.createRange();

    while (walker.nextNode()) {
      const textNode = walker.currentNode;
      const text = textNode.textContent;
      if (!text.trim()) continue;
      const el = textNode.parentElement;
      if (!el) continue;
      const cs = window.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;

      range.selectNode(textNode);
      const rects = range.getClientRects();
      if (!rects.length) continue;

      const screenFontSize = parseFloat(cs.fontSize) || 16;
      const thumbFontSize = (screenFontSize / editorZoom) * thumbScale * dpr;
      const font = `${cs.fontStyle} ${cs.fontWeight} ${thumbFontSize.toFixed(2)}px ${cs.fontFamily}`;
      const color = cs.color;

      const done = Boolean(el.closest(".task-text--done"));
      for (const rect of rects) {
        const contentX = (rect.left - editorRect.left) / editorZoom;
        const contentY = (rect.top - editorRect.top) / editorZoom;
        if (contentY > contentHeight) continue;
        draws.push({
          type: "text",
          text,
          font,
          color,
          alpha: done ? 0.6 : 1,
          tx: contentX * thumbScale * dpr,
          ty: (contentY + rect.height * 0.85) * thumbScale * dpr,
        });
        // A done task's text is struck through, as in the editor
        if (done) {
          draws.push({
            type: "line",
            color,
            x1: contentX * thumbScale * dpr,
            x2: (contentX + rect.width) * thumbScale * dpr,
            y: (contentY + rect.height * 0.55) * thumbScale * dpr,
            lineWidth: Math.max(0.5, thumbScale * dpr),
          });
        }
      }
    }

    // Task checkboxes (text tasks in their line, stroke tasks beside their ink)
    for (const box of editorElement.querySelectorAll(
      ".task-text-checkbox, .text-boxes__stroke-task",
    )) {
      const rect = box.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      const contentY = (rect.top - editorRect.top) / editorZoom;
      if (contentY > contentHeight) continue;
      const cs = window.getComputedStyle(box);
      const checked =
        box.classList.contains("task-text-checkbox--checked") ||
        box.getAttribute("aria-checked") === "true";
      draws.push({
        type: "checkbox",
        x: ((rect.left - editorRect.left) / editorZoom) * thumbScale * dpr,
        y: contentY * thumbScale * dpr,
        size: (rect.width / editorZoom) * thumbScale * dpr,
        color: checked ? cs.backgroundColor : cs.borderTopColor,
        checked,
        lineWidth: Math.max(0.5, (parseFloat(cs.borderTopWidth) || 1) * thumbScale * dpr),
      });
    }

    for (const cell of editorElement.querySelectorAll("td, th")) {
      const cs = window.getComputedStyle(cell);
      const rect = cell.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      const contentX = (rect.left - editorRect.left) / editorZoom;
      const contentY = (rect.top - editorRect.top) / editorZoom;
      if (contentY > contentHeight) continue;
      const bw = parseFloat(cs.borderTopWidth) || 0;
      if (bw <= 0) continue;
      // Fall back to a visible color when the computed border color is transparent
      // (happens when the ghost div is outside the full CSS cascade for --border-color vars).
      const borderColor = cs.borderTopColor === "rgba(0, 0, 0, 0)" ? "#cccccc" : cs.borderTopColor;
      draws.push({
        type: "rect",
        x: contentX * thumbScale * dpr,
        y: contentY * thumbScale * dpr,
        w: (rect.width / editorZoom) * thumbScale * dpr,
        h: (rect.height / editorZoom) * thumbScale * dpr,
        color: borderColor,
        lineWidth: Math.max(0.5, (bw / editorZoom) * thumbScale * dpr),
      });
    }
  } catch (e) {
    console.warn("[noteRenderer] text snapshot failed:", e);
  }
  return draws;
}

function drawTextSnapshot(ctx, draws) {
  for (const cmd of draws) {
    if (cmd.type === "rect") {
      ctx.strokeStyle = cmd.color;
      ctx.lineWidth = cmd.lineWidth;
      ctx.strokeRect(cmd.x, cmd.y, cmd.w, cmd.h);
    } else if (cmd.type === "line") {
      ctx.strokeStyle = cmd.color;
      ctx.lineWidth = cmd.lineWidth;
      ctx.beginPath();
      ctx.moveTo(cmd.x1, cmd.y);
      ctx.lineTo(cmd.x2, cmd.y);
      ctx.stroke();
    } else if (cmd.type === "checkbox") {
      const { x, y, size } = cmd;
      if (cmd.checked) {
        ctx.fillStyle = cmd.color;
        ctx.fillRect(x, y, size, size);
        // The check mark
        ctx.strokeStyle = "#fff";
        ctx.lineWidth = Math.max(1, size / 8);
        ctx.beginPath();
        ctx.moveTo(x + size * 0.22, y + size * 0.52);
        ctx.lineTo(x + size * 0.42, y + size * 0.72);
        ctx.lineTo(x + size * 0.78, y + size * 0.3);
        ctx.stroke();
      } else {
        ctx.strokeStyle = cmd.color;
        ctx.lineWidth = cmd.lineWidth;
        ctx.strokeRect(x, y, size, size);
      }
    } else {
      ctx.font = cmd.font;
      ctx.fillStyle = cmd.color;
      ctx.globalAlpha = cmd.alpha ?? 1;
      ctx.fillText(cmd.text, cmd.tx, cmd.ty);
      ctx.globalAlpha = 1;
    }
  }
}

/**
 * Render a high-quality note snapshot into a canvas.
 * Layers (in order): background fill → background pattern → media (images + first PDF page)
 *                    → strokes → text.
 *
 * Background/media/strokes are rendered via CanvasRenderer.renderSnapshot() — the
 * same one-shot rendering path used elsewhere, so thumbnails stay pixel-consistent
 * with the editor (dark-mode PDF inversion, light-palette strokes on white PDF
 * pages, etc.). Only the text layer has no CanvasRenderer equivalent and is
 * still handled here directly.
 *
 * @param {HTMLCanvasElement} canvas - Target canvas
 * @param {Object} note - Full note object (strokes, background, content HTML, media array)
 */
export async function renderNoteSnapshot(canvas, note) {
  const dpr = window.devicePixelRatio || 1;
  const thumbWidth = 360;
  const thumbHeight = 500;
  const maxContentWidth = 1200;

  canvas.width = thumbWidth * dpr;
  canvas.height = thumbHeight * dpr;

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  ctx.scale(dpr, dpr);

  // 1-3. Background + media + strokes, in correct z-order, via the shared
  // one-shot snapshot renderer. Dynamic imports keep pdfjs-dist out of the
  // module graph for test environments. CanvasRenderer requires a DOM element
  // to mount its internal canvases; a detached div satisfies it.
  const { CanvasRenderer } = await import("../components/NoteCanvas/CanvasRenderer.js");
  const { MediaManager } = await import("../components/NoteCanvas/MediaManager.js");
  const detachedMount = document.createElement("div");
  const renderer = new CanvasRenderer(detachedMount, { maxContentWidth });
  // Media items only need their bounds for renderSnapshot (it loads bitmaps itself
  // via getRenderedMedia) — construct directly rather than MediaManager.setItems(),
  // which would additionally kick off its own separate <img> preloading.
  const mediaManager = new MediaManager(note.id, note.media || []);
  renderer.setMediaManager(mediaManager);

  renderer.setData(note.strokes || [], note.background || "none");
  try {
    // Only the first PDF page is rendered, to keep thumbnail load time reasonable.
    await renderer.renderSnapshot(ctx, thumbWidth, thumbHeight, { maxPdfPages: 1 });
  } finally {
    renderer.destroy();
    mediaManager.destroy();
  }

  // 4. Text layer — the note's text boxes in a hidden off-screen element, laid
  //    out at 1200px width (the content coordinate space) by the editor's own
  //    box stylesheet (textBoxes.css), then walked with getBoundingClientRect().
  //    Same layout as the editor: boxes at their positions, the same font, line
  //    height and padding (no browser-specific rules, which once collapsed
  //    empty lines in Firefox).
  //    Task checkboxes come with it: text tasks in their line, stroke tasks
  //    left of their ink.
  if (hasStaticTextBoxes(note)) {
    const ghost = document.createElement("div");
    ghost.className = "text-boxes";
    // opacity:0 keeps the element invisible while still participating in layout
    // (visibility:hidden causes getBoundingClientRect to return zeros in some browsers).
    ghost.style.cssText =
      "position:fixed;left:0;top:-9999px;width:1200px;opacity:0;pointer-events:none;z-index:-1;";
    document.body.appendChild(ghost);
    try {
      // note.content is untrusted synced HTML — sanitized by the builder
      renderStaticTextBoxes(ghost, note.content, { tasks: note.tasks, strokes: note.strokes });
      drawTextSnapshot(ctx, snapshotTextLayout(ghost, thumbWidth, thumbHeight, dpr));
    } finally {
      document.body.removeChild(ghost);
    }
  }
}
