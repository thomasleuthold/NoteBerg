/**
 * ImageCropper - Handles image cropping and perspective correction
 */

import { t } from "../../i18n/index.js";
import { detectDocumentCorners } from "../../utils/documentDetector.js";
import {
  encodeCanvasToBlob,
  MAX_IMAGE_DIMENSION,
  normalizeDocumentLighting,
  warpPerspective,
} from "../../utils/imageUtils.js";

/**
 * Yield until after the browser has painted the newly mounted cropper DOM so
 * synchronous corner detection does not block the dialog's first frame.
 * @returns {Promise<void>}
 */
function afterPaint() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => setTimeout(resolve, 0));
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export class ImageCropper {
  constructor() {
    this.overlay = null;
    this.resolvePromise = null;
    this.rejectPromise = null;
    this.imageElement = null;
    this.originalImage = null;
    this._detectedCorners = null;
    this._detectedCornersPromise = null;
    this._appliedDetectedCorners = false;
    this._hasUserMovedCorner = false;
  }

  /**
   * Show the cropper UI
   * @param {HTMLImageElement|HTMLCanvasElement} image - The source image or canvas to crop
   * @param {Object} [options]
   * @param {"simple"|"perspective"} [options.initialMode="simple"] - Crop mode shown first
   * @param {boolean} [options.normalizeLighting=false] - Pre-check "normalize lighting"
   * @param {boolean} [options.autoDetectCorners=true] - Run background document corner detection on open
   * @param {string} [options.cancelLabel] - Label for the cancel button (e.g. "Retake")
   * @param {Object} [options.fallbackCorners] - Corners {tl, tr, br, bl} in image pixels,
   *   used only when detection on `image` itself finds nothing (e.g. the quad the live
   *   camera viewfinder was tracking when the shutter was pressed)
   * @returns {Promise<Blob|null>} - Resolves with the cropped image Blob, or null if cancelled
   */
  show(image, options = {}) {
    this.originalImage = image;
    this.options = options;
    this._detectedCorners = null;
    this._detectedCornersPromise = null;
    this._appliedDetectedCorners = false;
    this._hasUserMovedCorner = false;

    return new Promise((resolve, reject) => {
      this.resolvePromise = resolve;
      this.rejectPromise = reject;
      this._createDOM();

      if (options.autoDetectCorners !== false) {
        this._startCornerDetection({ defer: true });
      }
    });
  }

  _getSourceDimensions() {
    return {
      width: this.originalImage?.naturalWidth || this.originalImage?.width || 0,
      height: this.originalImage?.naturalHeight || this.originalImage?.height || 0,
    };
  }

  _startCornerDetection({ defer = true } = {}) {
    if (this._detectedCornersPromise) {
      return this._detectedCornersPromise;
    }

    const perspectiveModeBtn = this.overlay?.querySelector(".crop-mode-perspective");
    perspectiveModeBtn?.classList.add("is-detecting");

    // Detection on the image itself is preferred over fallbackCorners: it
    // reflects the actual pixels, including any camera movement between the
    // live viewfinder and the shutter press.
    const fallbackCorners = this.options?.fallbackCorners || null;
    this._detectedCornersPromise = (defer ? afterPaint() : Promise.resolve())
      .then(() => {
        if (!this.overlay?.isConnected) return null;
        return detectDocumentCorners(this.originalImage);
      })
      .catch((err) => {
        console.warn("[ImageCropper] Corner detection failed:", err);
        return null;
      })
      .then((corners) => {
        if (!this.overlay?.isConnected) return null;
        this._detectedCorners = corners || fallbackCorners;
        return this._detectedCorners;
      })
      .finally(() => {
        perspectiveModeBtn?.classList.remove("is-detecting");
        if (
          this.overlay &&
          this.overlay.dataset.cropMode === "perspective" &&
          !this._appliedDetectedCorners &&
          !this._hasUserMovedCorner
        ) {
          const perspectiveArea = this.overlay.querySelector("#perspective-area");
          if (perspectiveArea) {
            this._applyDetectedCornersToUI(perspectiveArea);
            this._drawPerspectiveLines(perspectiveArea);
          }
        }
      });

    return this._detectedCornersPromise;
  }

  _createDOM() {
    const initialMode = this.options?.initialMode || "simple";

    // Create crop overlay
    this.overlay = document.createElement("div");
    this.overlay.id = "crop-overlay";
    this.overlay.className = "crop-overlay active";
    this.overlay.dataset.cropMode = initialMode;

    // Create crop container
    const container = document.createElement("div");
    container.className = "crop-container";

    // Create mode toggle buttons
    const modeToggle = document.createElement("div");
    modeToggle.className = "crop-mode-toggle";

    const simpleModeBtn = document.createElement("button");
    simpleModeBtn.textContent = t("canvas.crop.simpleCrop");
    simpleModeBtn.className = `crop-mode-btn crop-mode-simple${initialMode === "simple" ? " active" : ""}`;
    simpleModeBtn.onclick = () => this._switchCropMode("simple");

    const perspectiveModeBtn = document.createElement("button");
    perspectiveModeBtn.textContent = t("canvas.crop.perspective");
    perspectiveModeBtn.className = `crop-mode-btn crop-mode-perspective${initialMode === "perspective" ? " active" : ""}`;
    perspectiveModeBtn.onclick = () => this._switchCropMode("perspective");

    modeToggle.appendChild(simpleModeBtn);
    modeToggle.appendChild(perspectiveModeBtn);

    // Display element for cropping: reuse a passed HTMLCanvasElement directly
    // (avoiding a redundant JPEG encode/decode round-trip) or create an <img>.
    const isCanvasSource = this.originalImage?.tagName === "CANVAS";
    if (isCanvasSource) {
      this.imageElement = this.originalImage;
      this.imageElement.className = "crop-image";
      const { width, height } = this._getSourceDimensions();
      if (width > 0 && height > 0) {
        this.imageElement.style.aspectRatio = `${width} / ${height}`;
      }
    } else {
      this.imageElement = document.createElement("img");
      this.imageElement.className = "crop-image";
      this.imageElement.src = this.originalImage.src;
    }

    // Create crop area
    const cropArea = document.createElement("div");
    cropArea.className = "crop-area";
    cropArea.id = "crop-area";
    cropArea.style.display = initialMode === "perspective" ? "none" : "block";

    // Create crop handles
    const handles = ["nw", "ne", "sw", "se"];
    handles.forEach((pos) => {
      const handle = document.createElement("div");
      handle.className = `crop-handle crop-${pos}`;
      handle.dataset.position = pos;
      cropArea.appendChild(handle);
    });

    // Create perspective corners
    const perspectiveArea = document.createElement("div");
    perspectiveArea.className = "perspective-area";
    perspectiveArea.id = "perspective-area";
    perspectiveArea.style.display = initialMode === "perspective" ? "block" : "none";

    const corners = [
      { name: "tl", label: "TL" },
      { name: "tr", label: "TR" },
      { name: "br", label: "BR" },
      { name: "bl", label: "BL" },
    ];
    corners.forEach((corner) => {
      const cornerHandle = document.createElement("div");
      cornerHandle.className = `perspective-corner perspective-${corner.name}`;
      cornerHandle.dataset.corner = corner.name;
      cornerHandle.innerHTML = `<span class="corner-label">${corner.label}</span>`;
      perspectiveArea.appendChild(cornerHandle);
    });

    // Create crop controls
    const controls = document.createElement("div");
    controls.className = "crop-controls";

    const normalizeLabel = document.createElement("label");
    normalizeLabel.className = "crop-normalize-label";
    const normalizeCheckbox = document.createElement("input");
    normalizeCheckbox.type = "checkbox";
    normalizeCheckbox.className = "crop-normalize-checkbox";
    normalizeCheckbox.id = "crop-normalize-checkbox";
    if (this.options?.normalizeLighting) {
      normalizeCheckbox.checked = true;
    }
    normalizeLabel.appendChild(normalizeCheckbox);
    normalizeLabel.appendChild(document.createTextNode(t("canvas.crop.normalizeLighting")));

    const applyBtn = document.createElement("button");
    applyBtn.textContent = t("canvas.crop.apply");
    applyBtn.className = "crop-btn crop-apply-btn";
    applyBtn.onclick = () => this._applyCrop();

    const cancelBtn = document.createElement("button");
    cancelBtn.textContent = this.options?.cancelLabel || t("canvas.crop.cancel");
    cancelBtn.className = "crop-btn crop-cancel-btn";
    cancelBtn.onclick = () => this._close(null);

    controls.appendChild(normalizeLabel);
    controls.appendChild(cancelBtn);
    controls.appendChild(applyBtn);

    // Wrap image + overlays so absolute positioning is relative to the image
    const imageWrapper = document.createElement("div");
    imageWrapper.className = "crop-image-wrapper";
    imageWrapper.appendChild(this.imageElement);
    imageWrapper.appendChild(cropArea);
    imageWrapper.appendChild(perspectiveArea);

    // Assemble UI
    container.appendChild(modeToggle);
    container.appendChild(imageWrapper);
    container.appendChild(controls);
    this.overlay.appendChild(container);
    document.body.appendChild(this.overlay);

    // Initialize crop area after image loads
    let initialized = false;
    const initCropAndPerspective = () => {
      if (initialized) return;
      const imgRect = this.imageElement.getBoundingClientRect();
      if (imgRect.width === 0 && imgRect.height === 0) return;
      initialized = true;

      const cropWidth = imgRect.width;
      const cropHeight = imgRect.height;
      const cropLeft = 0;
      const cropTop = 0;

      cropArea.style.left = `${cropLeft}px`;
      cropArea.style.top = `${cropTop}px`;
      cropArea.style.width = `${cropWidth}px`;
      cropArea.style.height = `${cropHeight}px`;

      this._initCropAreaDrag(cropArea, this.imageElement);
      // Perspective corners start at the full image edges (apply = no change)
      this._initPerspectiveCorners(perspectiveArea, this.imageElement);

      if (
        this.overlay &&
        this.overlay.dataset.cropMode === "perspective" &&
        !this._appliedDetectedCorners &&
        !this._hasUserMovedCorner &&
        this._detectedCorners
      ) {
        this._applyDetectedCornersToUI(perspectiveArea);
        this._drawPerspectiveLines(perspectiveArea);
      }
    };

    if (isCanvasSource) {
      initCropAndPerspective();
      if (!initialized && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(initCropAndPerspective);
      }
    } else {
      this.imageElement.onload = () => {
        initCropAndPerspective();
      };
      if (this.imageElement.complete && this.imageElement.naturalWidth > 0) {
        initCropAndPerspective();
      }
    }
  }

  _close(result) {
    if (this.overlay) {
      this.overlay.remove();
      this.overlay = null;
    }
    if (this.resolvePromise) {
      this.resolvePromise(result);
    }
  }

  async _switchCropMode(mode) {
    const cropArea = this.overlay.querySelector("#crop-area");
    const perspectiveArea = this.overlay.querySelector("#perspective-area");
    const simpleModeBtn = this.overlay.querySelector(".crop-mode-simple");
    const perspectiveModeBtn = this.overlay.querySelector(".crop-mode-perspective");

    this.overlay.dataset.cropMode = mode;

    if (mode === "simple") {
      cropArea.style.display = "block";
      perspectiveArea.style.display = "none";
      simpleModeBtn.classList.add("active");
      perspectiveModeBtn.classList.remove("active");
    } else {
      cropArea.style.display = "none";
      perspectiveArea.style.display = "block";
      simpleModeBtn.classList.remove("active");
      perspectiveModeBtn.classList.add("active");

      // Auto-position corners to detected document bounds if available and user hasn't moved them
      if (!this._appliedDetectedCorners && !this._hasUserMovedCorner) {
        if (this._detectedCorners) {
          this._applyDetectedCornersToUI(perspectiveArea);
        } else {
          await (this._detectedCornersPromise || this._startCornerDetection({ defer: false }));
          if (
            this.overlay &&
            this.overlay.dataset.cropMode === "perspective" &&
            !this._hasUserMovedCorner
          ) {
            this._applyDetectedCornersToUI(perspectiveArea);
          }
        }
      }

      // Draw lines now that the area is visible (offsetLeft/offsetTop need display != none)
      this._drawPerspectiveLines(perspectiveArea);
    }
  }

  async _applyCrop() {
    const mode = this.overlay.dataset.cropMode;
    const imgRect = this.imageElement.getBoundingClientRect();
    const normalize = this.overlay.querySelector("#crop-normalize-checkbox").checked;
    let canvas = null;

    if (mode === "perspective") {
      canvas = await this._applyPerspectiveCorrectionToCanvas(imgRect);
    } else {
      canvas = await this._applySimpleCropToCanvas(imgRect);
    }

    if (normalize) {
      normalizeDocumentLighting(canvas);
    }

    const blob = await encodeCanvasToBlob(canvas);
    this._close(blob);
  }

  async _applySimpleCropToCanvas(imgRect) {
    const cropArea = this.overlay.querySelector("#crop-area");
    const cropRect = cropArea.getBoundingClientRect();
    const { width: srcW, height: srcH } = this._getSourceDimensions();

    const scaleX = srcW / imgRect.width;
    const scaleY = srcH / imgRect.height;

    const cropX = (cropRect.left - imgRect.left) * scaleX;
    const cropY = (cropRect.top - imgRect.top) * scaleY;
    const cropWidth = cropRect.width * scaleX;
    const cropHeight = cropRect.height * scaleY;

    let outWidth = Math.max(1, Math.round(cropWidth));
    let outHeight = Math.max(1, Math.round(cropHeight));
    const downscaled = Math.max(outWidth, outHeight) > MAX_IMAGE_DIMENSION;
    if (downscaled) {
      const scale = MAX_IMAGE_DIMENSION / Math.max(outWidth, outHeight);
      outWidth = Math.max(1, Math.round(outWidth * scale));
      outHeight = Math.max(1, Math.round(outHeight * scale));
    }

    const canvas = document.createElement("canvas");
    canvas.width = outWidth;
    canvas.height = outHeight;
    const ctx = canvas.getContext("2d");
    if (downscaled) {
      ctx.imageSmoothingQuality = "high";
    }

    ctx.drawImage(
      this.originalImage,
      cropX,
      cropY,
      cropWidth,
      cropHeight,
      0,
      0,
      outWidth,
      outHeight,
    );

    return canvas;
  }

  async _applyPerspectiveCorrectionToCanvas(imgRect) {
    const perspectiveArea = this.overlay.querySelector("#perspective-area");
    const handles = {};
    perspectiveArea.querySelectorAll(".perspective-corner").forEach((corner) => {
      handles[corner.dataset.corner] = {
        x: parseFloat(corner.style.left) || corner.offsetLeft || 0,
        y: parseFloat(corner.style.top) || corner.offsetTop || 0,
      };
    });

    // Handle positions are in on-screen container pixels; map them to source pixels
    const containerRect = perspectiveArea.getBoundingClientRect();
    const imgOffsetX = imgRect.left - containerRect.left;
    const imgOffsetY = imgRect.top - containerRect.top;
    const { width: srcW, height: srcH } = this._getSourceDimensions();
    const scaleX = srcW / imgRect.width;
    const scaleY = srcH / imgRect.height;
    const toSource = ({ x, y }) => ({
      x: (x - imgOffsetX) * scaleX,
      y: (y - imgOffsetY) * scaleY,
    });

    const canvas = warpPerspective(this.originalImage, {
      tl: toSource(handles.tl),
      tr: toSource(handles.tr),
      br: toSource(handles.br),
      bl: toSource(handles.bl),
    });
    // Degenerate quad (no valid transform): fall back to a simple crop
    return canvas || this._applySimpleCropToCanvas(imgRect);
  }

  _initCropAreaDrag(cropArea, img) {
    let isDragging = false;
    let isResizing = false;
    let activePointerId = null;
    let resizeHandle = null;
    let startX = 0,
      startY = 0,
      startLeft = 0,
      startTop = 0,
      startWidth = 0,
      startHeight = 0;
    const imgRect = img.getBoundingClientRect();

    cropArea.addEventListener("pointerdown", (e) => {
      if (e.target.classList.contains("crop-handle")) {
        isResizing = true;
        resizeHandle = e.target.dataset.position;
        startWidth = cropArea.offsetWidth;
        startHeight = cropArea.offsetHeight;
      } else {
        isDragging = true;
      }
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      startLeft = cropArea.offsetLeft;
      startTop = cropArea.offsetTop;
      cropArea.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
    });

    cropArea.addEventListener("pointermove", (e) => {
      if ((!isDragging && !isResizing) || e.pointerId !== activePointerId) return;
      // Ignore stylus hover (no contact with screen)
      if (e.pressure === 0 && e.pointerType !== "mouse") return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;

      if (isDragging) {
        const newLeft = Math.max(0, Math.min(startLeft + dx, imgRect.width - cropArea.offsetWidth));
        const newTop = Math.max(0, Math.min(startTop + dy, imgRect.height - cropArea.offsetHeight));
        cropArea.style.left = `${newLeft}px`;
        cropArea.style.top = `${newTop}px`;
      } else if (isResizing) {
        let newWidth = startWidth;
        let newHeight = startHeight;
        let newLeft = startLeft;
        let newTop = startTop;

        if (resizeHandle.includes("e")) newWidth += dx;
        if (resizeHandle.includes("w")) {
          newWidth -= dx;
          newLeft += dx;
        }
        if (resizeHandle.includes("s")) newHeight += dy;
        if (resizeHandle.includes("n")) {
          newHeight -= dy;
          newTop += dy;
        }

        if (newWidth >= 50 && newHeight >= 50) {
          cropArea.style.width = `${newWidth}px`;
          cropArea.style.height = `${newHeight}px`;
          cropArea.style.left = `${newLeft}px`;
          cropArea.style.top = `${newTop}px`;
        }
      }
    });

    const endDrag = (e) => {
      if (e.pointerId !== activePointerId) return;
      isDragging = false;
      isResizing = false;
      activePointerId = null;
      try {
        cropArea.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* already released */
      }
    };
    cropArea.addEventListener("pointerup", endDrag);
    cropArea.addEventListener("pointercancel", endDrag);
  }

  _initPerspectiveCorners(perspectiveArea, img) {
    const imgRect = img.getBoundingClientRect();

    if (!this._appliedDetectedCorners) {
      const corners = {
        tl: { x: 0, y: 0 },
        tr: { x: imgRect.width, y: 0 },
        br: { x: imgRect.width, y: imgRect.height },
        bl: { x: 0, y: imgRect.height },
      };

      Object.entries(corners).forEach(([name, pos]) => {
        const handle = perspectiveArea.querySelector(`.perspective-${name}`);
        if (handle) {
          handle.style.left = `${pos.x}px`;
          handle.style.top = `${pos.y}px`;
        }
      });
    }

    perspectiveArea.querySelectorAll(".perspective-corner").forEach((handle) => {
      this._makeDraggable(handle, perspectiveArea);
    });
  }

  _applyDetectedCornersToUI(perspectiveArea) {
    if (!this._detectedCorners || !this.imageElement) return;

    const imgRect = this.imageElement.getBoundingClientRect();
    const { width: srcW, height: srcH } = this._getSourceDimensions();
    const origW = srcW || imgRect.width;
    const origH = srcH || imgRect.height;
    // Not laid out yet (detection can finish before the crop image loads):
    // leave the flag unset so initCropAndPerspective applies the corners once
    // the image has a size, instead of skipping both defaults and detection.
    if (origW <= 0 || origH <= 0 || imgRect.width <= 0 || imgRect.height <= 0) return;
    this._appliedDetectedCorners = true;

    const scaleX = imgRect.width / origW;
    const scaleY = imgRect.height / origH;

    const corners = {
      tl: { x: this._detectedCorners.tl.x * scaleX, y: this._detectedCorners.tl.y * scaleY },
      tr: { x: this._detectedCorners.tr.x * scaleX, y: this._detectedCorners.tr.y * scaleY },
      br: { x: this._detectedCorners.br.x * scaleX, y: this._detectedCorners.br.y * scaleY },
      bl: { x: this._detectedCorners.bl.x * scaleX, y: this._detectedCorners.bl.y * scaleY },
    };

    Object.entries(corners).forEach(([name, pos]) => {
      const handle = perspectiveArea.querySelector(`.perspective-${name}`);
      if (handle) {
        handle.style.left = `${pos.x}px`;
        handle.style.top = `${pos.y}px`;
      }
    });
  }

  _makeDraggable(element, container) {
    let isDragging = false;
    let activePointerId = null;
    let startX = 0,
      startY = 0,
      startLeft = 0,
      startTop = 0;

    element.addEventListener("pointerdown", (e) => {
      isDragging = true;
      this._hasUserMovedCorner = true;
      activePointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      startLeft = parseFloat(element.style.left) || element.offsetLeft || 0;
      startTop = parseFloat(element.style.top) || element.offsetTop || 0;
      element.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
    });

    element.addEventListener("pointermove", (e) => {
      if (!isDragging || e.pointerId !== activePointerId) return;
      // Ignore stylus hover (no contact with screen)
      if (e.pressure === 0 && e.pointerType !== "mouse") return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      element.style.left = `${startLeft + dx}px`;
      element.style.top = `${startTop + dy}px`;
      this._drawPerspectiveLines(container);
    });

    const endDrag = (e) => {
      if (e.pointerId !== activePointerId) return;
      isDragging = false;
      activePointerId = null;
      try {
        element.releasePointerCapture(e.pointerId);
      } catch (_) {
        /* already released */
      }
    };
    element.addEventListener("pointerup", endDrag);
    element.addEventListener("pointercancel", endDrag);
  }

  _drawPerspectiveLines(container) {
    container.querySelectorAll(".perspective-line").forEach((l) => {
      l.remove();
    });
    const corners = {};
    container.querySelectorAll(".perspective-corner").forEach((c) => {
      corners[c.dataset.corner] = {
        x: parseFloat(c.style.left) || c.offsetLeft || 0,
        y: parseFloat(c.style.top) || c.offsetTop || 0,
      };
    });

    const lines = [
      ["tl", "tr"],
      ["tr", "br"],
      ["br", "bl"],
      ["bl", "tl"],
    ];
    lines.forEach(([p1, p2]) => {
      const c1 = corners[p1];
      const c2 = corners[p2];
      if (!c1 || !c2) return;
      const line = document.createElement("div");
      line.className = "perspective-line";
      const length = Math.sqrt((c2.x - c1.x) ** 2 + (c2.y - c1.y) ** 2);
      const angle = (Math.atan2(c2.y - c1.y, c2.x - c1.x) * 180) / Math.PI;
      line.style.width = `${length}px`;
      line.style.left = `${c1.x}px`;
      line.style.top = `${c1.y}px`;
      line.style.transform = `rotate(${angle}deg)`;
      container.appendChild(line);
    });
  }
}
