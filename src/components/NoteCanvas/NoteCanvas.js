/**
 * NoteCanvas - Main entry point for virtualized note rendering
 *
 * Coordinates the VirtualScroller, CanvasRenderer, and SpatialIndex
 * to provide smooth 60fps scrolling and instant zoom for large notes.
 * Supports both viewing and drawing with stylus/pen input.
 */

import { t } from "../../i18n/index.js";
import { forceRecognition } from "../../modules/autoRecognition.js";
import { normalizeContentBoxes } from "../../modules/boxShifts.js";
import { getEncryptionKey, isAppUnlocked } from "../../modules/masterPassword.js";
import {
  exitFullscreen,
  isFullscreenAvailable,
  onFullscreenChange,
  toggleFullscreen,
} from "../../modules/ncFullscreen.js";
import { storedMedia } from "../../modules/noteMerge.js";
import { NoteVersioner } from "../../modules/noteVersions.js";
import { downloadPdfBytes, exportNoteToPdf } from "../../modules/pdfExport.js";
import { getPdfOutline, importPdf, loadPdfPage, openPdfFile } from "../../modules/pdfManager.js";
import {
  outlineFileId,
  pageItemFor,
  pageNavigatorItems,
  pagesInOrder,
} from "../../modules/pdfPageList.js";
import { navigateTo } from "../../modules/router.js";
import {
  adoptRemoteNote,
  cleanupNoteMedia,
  deleteNote,
  generateId,
  getFile,
  getNote,
  missingNoteMedia,
  noteSyncUnchanged,
  readStoredNoteText,
  registerPendingUpload,
  remoteNoteChange,
  saveFile,
  saveMediaForNote,
  takeInStoredNote,
  updateNote,
  updateNoteCoalesced,
} from "../../modules/storage.js";
import {
  closePageMenu,
  renderPageButton,
  showPageMenu,
  stopPageButton,
  updatePageButton,
} from "./pdfPages/pageControls.js";
import {
  chooseBlankFormat,
  choosePdfPages,
  closePageDialog,
  openPagesDialog,
  pagesDialogElement,
  refreshPagesDialog,
} from "./pdfPages/pageDialogs.js";
import {
  blankPageItem,
  deleteResultMessage,
  pdfPageItems,
  proposedFormat,
} from "./pdfPages/pageItems.js";
import {
  currentPages,
  deletePages,
  insertPages,
  PageLayoutCommand,
} from "./pdfPages/pageLayout.js";
import {
  refusedBeforeAsking,
  runPageOperation,
  showPageNotice,
} from "./pdfPages/pageOperationRunner.js";

const _IS_NEXTCLOUD = import.meta.env.VITE_PLATFORM === "nextcloud";

// What each save writes, and so what it stamps (NoteCanvas._versionFields)
const _SAVE_STAMPS = {
  strokes: { kinds: ["strokes"] },
  media: { kinds: ["media"], fields: ["pdfSource"] },
  tasks: { kinds: ["tasks"] },
  recordings: { kinds: ["recordings"] },
  penPresets: { fields: ["penPresets"] },
  background: { fields: ["background"] },
};

function _isAndroid() {
  return typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
}

import { getScratchOutEnabled, setScratchOutEnabled } from "../../modules/displayPrefs.js";
import { HELP_IDS } from "../../modules/helpGuidance.js";
import { computeTakeIn, editorView } from "../../modules/liveTakeIn.js";
import { fitRectToPage } from "../../modules/pageGeometry.js";
import { isSharingEnabled, SHARING_PREF_EVENT } from "../../modules/sharing/enabled.js";
import { getNotebookPermissions } from "../../modules/sharing/notePermissions.js";
import {
  SHARE_ACCESS_REDUCED_EVENT,
  SHARE_ENDED_EVENT,
} from "../../modules/sharing/shareEvents.js";
import { deriveSuggestedTitle, deriveTaskDetails } from "../../modules/taskDetails.js";
import {
  getNextTaskStatus,
  isTaskCompleted,
  normalizeTaskStatus,
  TASK_PRIORITY,
  TASK_STATUS,
} from "../../modules/taskManager.js";
import { getIcon } from "../../utils/icons.js";
import { captureFromCamera, pickImages, processImageFile } from "../../utils/imageUtils.js";
import {
  drawStroke as sharedDrawStroke,
  getThemePalette as sharedGetThemePalette,
} from "../../utils/noteRenderer.js";
import { notePenDown, notePenUp, perfAsync, perfStep, perfSync } from "../../utils/perfMonitor.js";
import { startHelpTour } from "../HelpOverlay.js";
import { getHelpContent, getHelpLabels } from "../helpContent.js";
import {
  showAlertDialog,
  showConfirmDialog,
  showProgressDialog,
  showRecognitionOptionsDialog,
  showRecognizedTextModal,
} from "../modals.js";
import { AppClipboard } from "./AppClipboard.js";
import { CanvasRenderer } from "./CanvasRenderer.js";
import { ContextFloatingMenu } from "./ContextFloatingMenu.js";
import { ImageCropper } from "./ImageCropper.js";
import { InputHandler } from "./InputHandler.js";
import { MediaManager } from "./MediaManager.js";
import { MediaOverlay } from "./MediaOverlay.js";
import { SelectionOverlay } from "./SelectionOverlay.js";
import { TaskCheckboxLayer } from "./TaskCheckboxLayer.js";
import "./NoteCanvas.css";
import {
  collectHighlightBands,
  collectMatchPositions,
} from "../../modules/recognition/regionSearch.js";
import { searchRegex } from "../../utils/searchPattern.js";
import {
  CropImageCommand,
  DeleteMediaCommand,
  DrawStrokeCommand,
  EraseStrokePartsCommand,
  EraseStrokesCommand,
  InsertMediaCommand,
  MarkTaskCommand,
  PasteStrokesCommand,
  ReorderMediaCommand,
  ShiftContentCommand,
  TransformMediaCommand,
  TransformStrokesCommand,
} from "./commands/index.js";
import { HistoryManager } from "./HistoryManager.js";
import { LiveRefresh } from "./liveRefresh.js";
import { LiveText } from "./liveText.js";
import { NoteNavigator } from "./NoteNavigator.js";
import { NoteToolbar } from "./NoteToolbar.js";
import { PdfTextLayerManager } from "./PdfTextLayerManager.js";
import { normalizePenPresets } from "./penPresets.js";
import { RecordingManager } from "./RecordingManager.js";
import { SoundDialog } from "./SoundDialog.js";
import { SpatialIndex } from "./SpatialIndex.js";
import { StrokeManager } from "./StrokeManager.js";
import { detectLineIndentation, detectStrokeLines } from "./strokeLineDetection.js";
import { TextLayer } from "./TextLayer.js";
import { VirtualScroller } from "./VirtualScroller.js";

// Selection handle constants (exported for use by CanvasRenderer)
export const SELECTION_HANDLE_SIZE = 15; // Visual size in content pixels (scaled by zoom)
export const SELECTION_HANDLE_HIT_AREA = 25; // Hit area for touch/click detection
export const ROTATION_HANDLE_OFFSET = 25; // Distance of rotation handle from top edge
export const MEDIA_HANDLE_SIZE = 15; // Larger handles for media
export const SELECTION_BOUNDS_PADDING = 2; // Padding around selection bounds
export const MIN_SELECTION_SIZE = 10; // Minimum width/height during resize

// Scratch-out gesture detection constants
const SCRATCH_MIN_POINTS = 30; // Minimum points in stroke to consider as scratch
const SCRATCH_MIN_SIZE = 30; // Minimum width/height to avoid accidental triggers
const SCRATCH_DENSITY_THRESHOLD = 5.0; // Ink-to-diagonal ratio (strokes < threshold < scratch)
const SCRATCH_DIRECTION_THRESHOLD = 8; // Minimum movement to register direction change
const SCRATCH_MIN_DIRECTION_CHANGES = 4; // Minimum back-and-forth changes (4 turns = 5 segments)
const SCRATCH_ERASE_PADDING = 15; // Padding around gesture bounds for erasing

// Cap on reading an inserted image's natural dimensions, which only refines the
// insert placeholder's aspect ratio. Generous enough for a large photo on a slow
// device, short enough that a file the decoder cannot handle never leaves a
// dimension read hanging.
const IMAGE_SIZE_READ_TIMEOUT = 3000; // ms

// Provisional size for an insert placeholder, used for the frames between the
// insert starting and the image's real dimensions being known. 4:3 matches the
// common camera aspect ratio, so the box rarely shifts much when refined.
const PLACEHOLDER_WIDTH = 800;
const PLACEHOLDER_HEIGHT = 600;

// Shared empty result for the stroke-task lookup, so the common "no tasks" case
// allocates nothing on the per-frame path. Never mutated.
const EMPTY_TASKS = Object.freeze([]);
// Room below the lowest ink or media, to keep writing
const CONTENT_PADDING_BELOW = 500;
// The notebook's full sync from the live look (what the open note's own sync
// leaves to it) at most this often
const FULL_LIVE_SYNC_INTERVAL_MS = 15_000;
// Storage-worker messages that answer one of the editor's requests (_askWorker)
const WORKER_ANSWERS = new Set([
  "CONTENT",
  "CONTENT_SAVED",
  "TAKEN",
  "TEXT_MERGED",
  "LIVE_SYNCED",
  "LIVE_SYNC_COMMITTED",
]);

/**
 * Compute selection handle positions for a given bounds
 * @param {Object} bounds - {minX, minY, maxX, maxY}
 * @param {number} zoomScale - Current zoom level
 * @returns {Array<{key: string, x: number, y: number}>} Array of handle positions
 */
export function getSelectionHandles(bounds, zoomScale) {
  const { minX, minY, maxX, maxY } = bounds;
  const width = maxX - minX;
  const height = maxY - minY;
  const rotateOffset = ROTATION_HANDLE_OFFSET / zoomScale;

  return [
    { key: "rotate", x: minX + width / 2, y: minY - rotateOffset },
    { key: "nw", x: minX, y: minY },
    { key: "n", x: minX + width / 2, y: minY },
    { key: "ne", x: maxX, y: minY },
    { key: "e", x: maxX, y: minY + height / 2 },
    { key: "se", x: maxX, y: maxY },
    { key: "s", x: minX + width / 2, y: maxY },
    { key: "sw", x: minX, y: maxY },
    { key: "w", x: minX, y: minY + height / 2 },
  ];
}

/**
 * Compute media handle positions (rotated)
 * @param {Object} item - Media item {x, y, width, height, rotation}
 * @param {number} zoomScale - Current zoom level
 * @returns {Array<{key: string, x: number, y: number}>}
 */
export function getMediaHandles(item, zoomScale) {
  const { x, y, width, height, rotation = 0 } = item;
  const cx = x + width / 2;
  const cy = y + height / 2;
  const rotateOffset = (ROTATION_HANDLE_OFFSET + 10) / zoomScale; // Slightly further out

  // Helper to rotate a point around center
  const rotatePoint = (px, py) => {
    if (rotation === 0) return { x: px, y: py };
    const rad = (rotation * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return {
      x: cx + (px - cx) * cos - (py - cy) * sin,
      y: cy + (px - cx) * sin + (py - cy) * cos,
    };
  };

  // Define unrotated handle positions
  const handles = [
    { key: "rotate", x: cx, y: y - rotateOffset },
    { key: "nw", x: x, y: y },
    { key: "n", x: cx, y: y },
    { key: "ne", x: x + width, y: y },
    { key: "e", x: x + width, y: cy },
    { key: "se", x: x + width, y: y + height },
    { key: "s", x: cx, y: y + height },
    { key: "sw", x: x, y: y + height },
    { key: "w", x: x, y: cy },
  ];

  // Apply rotation
  return handles.map((h) => {
    const p = rotatePoint(h.x, h.y);
    return { key: h.key, x: p.x, y: p.y };
  });
}

export class NoteCanvas {
  /**
   * @param {HTMLElement} containerElement - Container to mount into
   * @param {Object} options
   * @param {number} options.maxContentWidth - Maximum content width (default 1200)
   */
  constructor(containerElement, options = {}) {
    this.containerElement = containerElement;
    this.maxContentWidth = options.maxContentWidth || 1200;

    // Modules
    this.scroller = null;
    this.renderer = null;
    this.spatialIndex = null;
    this.inputHandler = null;
    this.mediaManager = null;
    this.strokeManager = null;
    this.mediaOverlay = null;
    this.selectionOverlay = null;
    this.taskCheckboxLayer = null;
    this.pdfTextLayerManager = null;
    this.toolbar = null;
    this.contentHeight = 0;
    this.recordingManager = null;
    this.soundDialog = null;

    // State
    this.noteId = null;
    this.noteData = null;
    this.pendingLiveUpdate = false;
    this._pendingMediaUpdate = false;
    this.isInitialized = false;

    // Zoom state
    this.zoomScale = 1.0;
    this.minZoom = 0.5;
    this.maxZoom = 4.0;
    this.zoomStep = 0.05;

    // Gesture tracking
    this.activePointers = new Map();
    this.lastTouchDistance = null;
    this.initialPinchZoom = null;
    this._isZooming = false; // Flag to suppress scroll events during zoom
    this._pinchFromTouch = false; // Current pinch is driven by touch events (see _onTouchMoveNav)
    this._textModePanState = null; // Touch-pan state for text mode (threshold detection)
    this._textTapCancelled = false; // The text-mode touch that ended was no tap (TextLayer)
    this.lastTouchX = null;
    this.lastTouchY = null;

    // Momentum scrolling
    this.velocityX = 0;
    this.velocityY = 0;
    this.lastMoveTime = 0;
    this.momentumReqId = null;

    // Scroll throttling (requestAnimationFrame batching)
    this._scrollRafId = null;
    this._pendingScroll = null;

    // Drawing state
    // What the user may do with this note: a notebook shared with them can be
    // view-only, and none lets them delete, move or copy its notes
    this.permissions = { canEdit: true, canManage: true };
    this.readOnly = false;
    this.mode = "pan"; // 'pan' | 'draw' | 'eraser' | 'lasso'
    this.currentPenColorIndex = 0;
    this.currentPenWidth = 2;
    this.autoSwitchedToDrawMode = false;
    this.lassoPoints = []; // Points for lasso selection
    this.stylusDetected = false; // Track if a stylus has been used in this session
    this.transformState = null; // { mode: 'move'|'resize', handle, startX, startY, initialBounds, initialStrokes }
    this.strokesChanged = false; // Track if strokes have been modified
    this.mediaChanged = false; // Track if media has been modified
    // Coalescing media-save state. Rapid edits (pointerup, insert, reorder) collapse
    // into one in-flight save plus at most one trailing run, so concurrent WebDAV
    // PUTs to the same media file can't collide (423 Locked) and cleanupNoteMedia
    // never deletes a binary a newer edit just added.
    this._mediaSaveRunning = null; // Promise of the active runner, or null
    this._mediaSaveDirty = false; // A save was requested while the runner was busy
    this._mediaSaveProgress = null; // onProgress cb for the next executed run
    // Promises of in-flight insertImage() calls. destroy() awaits these, because
    // an insert that has not yet reached its _saveMediaChanges() has nothing in
    // _mediaSaveRunning to wait on — closing the note mid-insert would otherwise
    // drop the image (the file is stored, but the note JSON never references it).
    this._pendingImageInserts = new Set();
    this.textChanged = false; // Track if text content has been modified
    this.activeSearchQuery = null; // Track active search query for highlighting
    this.mediaDragState = null; // { item, startX, startY, initialX, initialY }
    this.selectedMediaId = null; // Track selected media item
    this.penPresets = null; // Pen presets configuration
    this.selectedTaskId = null; // Track selected task ID for removal
    this.taskSelectionBounds = null; // Track bounds for task selection in non-lasso mode

    // Long press state
    this.longPressTimer = null;
    this.longPressStart = null;

    // Undo/redo history
    this.historyManager = null;
    this.insertSpaceState = null; // { startY: number, currentY: number }

    // Eraser batching for undo (multiple strokes erased in one gesture = one undo)
    this._eraserBatch = null;

    // Eraser settings
    this.eraserMode = "stroke"; // 'stroke' | 'part'
    this.eraserSize = 20; // diameter in screen pixels
    this.eraserHighlighterOnly = false;
    this.scratchOutEnabled = getScratchOutEnabled(); // scribbling over ink in draw mode erases it
    this._partEraserOps = null; // Array of ops accumulated during a part-erase gesture

    // Bind methods
    this._onScroll = this._onScroll.bind(this);
    this._onViewportResize = this._onViewportResize.bind(this);
    this._onThemeChange = this._onThemeChange.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onPointerDownNav = this._onPointerDownNav.bind(this);
    this._onPointerMoveNav = this._onPointerMoveNav.bind(this);
    this._onPointerUpNav = this._onPointerUpNav.bind(this);
    this._onTouchMoveNav = this._onTouchMoveNav.bind(this);
    this._onTouchEndNav = this._onTouchEndNav.bind(this);
    this._onPointerMoveHover = this._onPointerMoveHover.bind(this);
    this._onPointerLeaveHover = this._onPointerLeaveHover.bind(this);
    this._onWindowPointerEnd = this._onWindowPointerEnd.bind(this);
    this._onVisibilityChange = this._onVisibilityChange.bind(this);
    this._onStrokeStart = this._onStrokeStart.bind(this);
    this._onStrokeMove = this._onStrokeMove.bind(this);
    this._onStrokeEnd = this._onStrokeEnd.bind(this);
    this._onKeyDown = this._onKeyDown.bind(this);
    this._onShareEnded = this._onShareEnded.bind(this);
    this._onAccessReduced = this._onAccessReduced.bind(this);
    this._onWorkerMessage = this._onWorkerMessage.bind(this);
    // Text requests to the storage worker awaiting an answer: requestId -> resolve
    this._contentRequests = new Map();
    this._nextContentRequest = 0;
    this._onDataChange = this._onDataChange.bind(this);
    this._onRecognitionJobComplete = this._onRecognitionJobComplete.bind(this);
    // Looks now and then for someone else's changes to the open note (liveRefresh.js)
    this.liveRefresh = null;
    this._lastFullLiveSync = Number.NEGATIVE_INFINITY;
    this._onUserInput = this._onUserInput.bind(this);
    this._onPenHover = this._onPenHover.bind(this);
    this._onConnectivityChange = this._onConnectivityChange.bind(this);
    this._onSharingPreference = () => this.liveRefresh?.refresh();
  }

  /**
   * Applies live updates from storage (e.g., after a sync) without a full reload.
   * This merges remote changes with local, in-memory changes to prevent data loss,
   * especially for strokes drawn while the sync was in progress.
   */
  async applyLiveUpdate() {
    if (!this.noteId || !this.isInitialized) return false;

    const openNoteId = this.noteId;
    const end = perfStep("live take-in");
    try {
      // The merge runs where the stored note is read (the storage worker, or the
      // Nextcloud app's note-file worker); only the delta comes back here
      const delta = await this._takeInOffThread();
      // destroy() may have run during the await; the user may have started drawing
      if (this.noteId !== openNoteId || !this.isInitialized) return false;
      if (delta === null) {
        console.warn("[NoteCanvas] Note not found during live update. Cannot apply changes.");
        return false;
      }
      if (this._deferWhileWriting()) return false;
      if (delta !== undefined) return perfSync("take-in apply", () => this._applyTakeIn(delta));
    } finally {
      end();
    }

    // No worker to do it (tests): read and merge here, as before
    const freshDataFromDB = await getNote(openNoteId);
    if (!freshDataFromDB) {
      console.warn("[NoteCanvas] Note not found during live update. Cannot apply changes.");
      return false;
    }
    if (this.noteId !== openNoteId || !this.isInitialized) return false;
    if (this._deferWhileWriting()) return false;
    return this._takeInNote(freshDataFromDB);
  }

  /**
   * The stored note taken in against what the editor holds, computed off the main
   * thread.
   * @returns {Promise<object|null|undefined>} the delta; null when the note is not
   *   there (or cannot be read now); undefined when no worker can do it
   * @private
   */
  async _takeInOffThread() {
    if (_IS_NEXTCLOUD) {
      const read = await takeInStoredNote(this.noteId, this._editorView());
      return read ? read.delta : null;
    }
    if (!this.strokeManager?.worker) return undefined;
    const answer = await this._askWorker({
      type: "TAKE_IN",
      noteId: this.noteId,
      view: this._editorView(),
      key: this._encryptionKey(),
    });
    return answer?.delta ?? null;
  }

  /**
   * Merge a stored version of the open note into what the editor holds, with
   * the same merge every other path uses (noteMerge.js, DESIGN §10.7): elements
   * by version, deletions win unless undone, recorded insert spaces replayed,
   * fields by their stamps. The user's edits not saved yet are stamped first, so
   * they count as the newer ones they are. Text is LiveText's (liveText.js).
   *
   * Synchronous, so a caller can move its own bookkeeping in the same step (the
   * Nextcloud build's live update, see _liveCheckNextcloud).
   *
   * Strokes that only arrived are appended and painted on their own, keeping
   * the undo history (its commands address strokes by index, and appending moves
   * none). Anything else (a stroke removed or moved, media or background
   * changed) rebuilds the canvas and clears the history.
   *
   * Only what the editor holds beyond the stored version is written back.
   * Writing the merge unconditionally made every live update a save, and two
   * editors open on the same note would then hand uploads back and forth forever.
   *
   * @param {object} fresh - the note as stored
   * @returns {boolean} whether anything the editor shows changed
   * @private
   */
  _takeInNote(fresh) {
    // Encrypted blobs ({data,iv,version}) from a native client with local
    // encryption are treated as empty rather than iterated
    const list = (value) => (Array.isArray(value) ? value : []);
    const stored = {
      ...fresh,
      strokes: list(fresh.strokes),
      media: list(fresh.media),
      tasks: list(fresh.tasks),
    };
    const view = this._editorView();
    return this._applyTakeIn(perfSync("take-in merge", () => computeTakeIn(view, stored)));
  }

  /**
   * What the editor holds, compactly, for a take-in computed elsewhere
   * (liveTakeIn.js): its edits are stamped first, so they count as the newer
   * ones they are.
   * @private
   */
  _editorView() {
    this.versions?.stamp(this.noteData);
    // Strokes changed since storage last confirmed a save go whole; a stroke
    // manager that does not track that (tests) sends every stroke whole
    const unconfirmed = this.strokeManager?.unconfirmedStrokes
      ? this.strokeManager.unconfirmedStrokes()
      : (this.noteData.strokes ?? []);
    return editorView(this.noteData, unconfirmed);
  }

  /**
   * Apply what a take-in found (computeTakeIn, liveTakeIn.js): only what changed
   * is touched. Strokes that only arrived are appended and painted on their own,
   * keeping the undo history (its commands address strokes by index, and
   * appending moves none). Anything else rebuilds the canvas and clears the history.
   * @param {object} delta
   * @returns {boolean} whether anything the editor shows changed
   * @private
   */
  _applyTakeIn(delta) {
    const data = this.noteData;
    const list = (value) => (Array.isArray(value) ? value : []);
    const keyOf = (s) => s.id ?? JSON.stringify(s);
    const { parts, stored } = delta;
    const { added, changed, order } = delta.strokes;
    const incremental =
      !delta.strokesChanged &&
      !delta.mediaChanged &&
      !delta.backgroundChanged &&
      !delta.pageFormatChanged;

    // --- UPDATE IN-MEMORY DATA IN-PLACE ---
    // Modules (stroke manager, renderer) hold references to these arrays
    if (order) {
      // Removed or restored strokes: the list as merged, in its order
      const byId = new Map(data.strokes.map((s) => [keyOf(s), s]));
      for (const s of [...added, ...changed]) byId.set(keyOf(s), s);
      const next = order.map((id) => byId.get(id)).filter(Boolean);
      data.strokes.length = 0;
      Array.prototype.push.apply(data.strokes, next);
    } else {
      if (changed.length > 0) {
        const at = new Map(data.strokes.map((s, i) => [keyOf(s), i]));
        for (const stroke of changed) {
          const index = at.get(keyOf(stroke));
          if (index !== undefined) data.strokes[index] = stroke;
        }
      }
      for (const stroke of added) {
        data.strokes.push(stroke);
        if (incremental) this.spatialIndex.insert(stroke, data.strokes.length - 1);
      }
    }
    if (!incremental) data.media = parts.media;
    data.deletedStrokes.length = 0;
    Array.prototype.push.apply(data.deletedStrokes, parts.deletedStrokes);
    data.deletedMedia = parts.deletedMedia;
    data.tasks = parts.tasks;
    data.deletedTasks = parts.deletedTasks;
    data.tombstones = parts.tombstones;
    const shiftsChanged = (parts.shifts?.length ?? 0) !== (data.shifts?.length ?? 0);
    data.shifts = parts.shifts;
    data.fieldVersions = parts.fieldVersions;
    data.penPresets = parts.penPresets ? normalizePenPresets(parts.penPresets) : data.penPresets;
    const presetsChanged =
      parts.penPresets != null &&
      JSON.stringify(data.penPresets) !== JSON.stringify(this.penPresets);
    data.recordings = parts.recordings;
    data.deletedRecordings = parts.deletedRecordings;
    data.title = parts.title;
    data.pdfSource = parts.pdfSource;
    data.background = parts.background;
    data.pageFormat = parts.pageFormat;
    if (this.renderer) this.renderer.pageFormat = data.pageFormat ?? null;
    data.recognition = parts.recognition;
    data.modified = stored.modified;
    data.lastSyncedEtag = stored.lastSyncedEtag;
    data.synced = stored.synced;
    // The editor shows this now: none of it is the user's doing
    this.versions?.adopt(data);
    // What came from storage is stored: it need not be sent again
    this.strokeManager?.markStored?.([...added, ...changed]);

    // --- UPDATE MODULES ---
    if (delta.strokesAhead && !this.readOnly) {
      // The merged state needs to be saved back: strokes storage lacks go again
      this.strokeManager.markDirty();
      this.strokeManager.markUnstored?.(delta.strokes.missing);
      // The Nextcloud app writes strokes only when asked: at the user's next pause
      if (_IS_NEXTCLOUD) this.liveRefresh?.whenIdle(() => this.strokeManager?.forceSave());
    }
    if (incremental) {
      // Nothing is repainted: only what arrived is drawn
      this.renderer.drawAddedStrokes(added);
    } else {
      // Selections address strokes by index and overlays sit where items were
      this._clearSelections();
      this.spatialIndex.build(data.strokes);
      this.mediaManager.setItems(data.media);
      this.renderer.setData(data.strokes, data.background);
      this.renderer.showA4PageBreaks =
        !data.pdfSource && !this.mediaManager.getItems().some((i) => i.type === "pdf-page");
      // Force redraw immediately to show updated state (we know we aren't drawing)
      this.renderer.forceRedraw();
      this._renderPdfControls();
      // External changes moved strokes that undo commands address by index
      this.historyManager?.clear();
      // The page list changed elsewhere: an open page dialog closes, with a
      // message; what it offers may be gone (§4.3)
      if (delta.mediaChanged) closePageDialog({ changed: true, nc: this });
      // Pages added, removed or moved elsewhere: the chapters follow them
      if (delta.mediaChanged && this.navigator) {
        this._loadPdfOutline().then(() => this.navigator && this._updateNavigatorSubjects());
      }
    }
    // Someone else's ink or media below the end of the page: room to scroll to it
    const needed = this._contentBottom() + CONTENT_PADDING_BELOW;
    if (needed > this.contentHeight) this._expandCanvas(needed - this.contentHeight);
    if (presetsChanged) {
      this.penPresets = data.penPresets;
      this.toolbar?.setPresets(this.penPresets);
    }
    // A recording someone else added or deleted: shown, and kept by the next
    // save of this editor's own (on the Nextcloud app that save also removes
    // every file it does not list)
    if (delta.recordingsChanged && this.recordingManager) {
      this.recordingManager.setRecordings(data.recordings);
      this.soundDialog?.refresh?.();
    }
    // Shifts another device recorded: the text boxes here follow them too
    if (shiftsChanged) this._placeBoxesByShifts();
    if (delta.tasksAhead) this._saveTasks();
    if (delta.tasksChanged) this._updateTaskCheckboxes();
    if (!incremental || delta.tasksChanged || added.some((s) => s.type === "marker")) {
      this._updateNavigatorSubjects();
    }

    // The owner deleted the note while it is open here: the merge kept what this
    // user wrote (in the owner's recycle bin), but nothing more can be added, and
    // this user cannot restore it (DESIGN §10.3 G)
    if (stored.deleted && !this.readOnly && this.permissions && !this.permissions.canManage) {
      this._becomeReadOnly(t("sharing.deletedByOwner.notice"));
    }

    const shown = !incremental || added.length > 0 || delta.tasksChanged || delta.recordingsChanged;
    if (shown) {
      console.log(
        `[NoteCanvas] Live update applied (${incremental ? `${added.length} stroke(s) added` : "rebuilt"}). Stroke count: ${list(data.strokes).length}`,
      );
    }
    return shown;
  }

  /** The lowest point of the note's ink and media, in content coordinates. @private */
  _contentBottom() {
    let bottom = this.spatialIndex.getContentBounds()?.maxY ?? 0;
    for (const item of this.noteData.media ?? []) {
      bottom = Math.max(bottom, (item.y || 0) + (item.height || 0));
    }
    return bottom;
  }

  /** Drop the lasso, task and media selections and their overlays. @private */
  _clearSelections() {
    this.renderer.setSelectedStrokes(new Set(), null);
    this.selectedTaskId = null;
    this.taskSelectionBounds = null;
    this.selectionOverlay?.hide();
    if (this.selectedMediaId) {
      this.selectedMediaId = null;
      this.renderer.setSelectedMedia(null);
      this.mediaOverlay?.hide();
    }
  }

  /**
   * Stamp the user's edits of what a save is about to write, and return the
   * note's version bookkeeping to send with it (DESIGN §10.7).
   * @param {"strokes"|"media"|"tasks"|"recordings"|"penPresets"|"background"} what
   * @returns {{tombstones?: object, shifts?: Array, fieldVersions?: object}|undefined}
   * @private
   */
  _versionFields(what) {
    if (!this.versions || !this.noteData || this.readOnly) return undefined;
    const { kinds = [], fields = [] } = _SAVE_STAMPS[what] ?? {};
    this.versions.stamp(this.noteData, { kinds, fields });
    const { tombstones, shifts, fieldVersions } = this.noteData;
    const out = {};
    if (tombstones) out.tombstones = tombstones;
    if (shifts?.length) out.shifts = shifts;
    if (fieldVersions) out.fieldVersions = fieldVersions;
    return out;
  }

  /**
   * Load and render a note
   * @param {string} noteId - ID of the note to load
   * @param {Object|string|null} options - Options object or search query string (legacy)
   * @param {string} options.searchQuery - Optional search query to highlight
   * @param {string} options.taskId - Optional task ID to scroll to
   */
  async load(noteId, options = {}) {
    const { searchQuery = null, taskId = null } =
      typeof options === "string" ? { searchQuery: options } : options || {};
    this.noteId = noteId;
    this.activeSearchQuery = searchQuery;

    // Fetch note data
    this.noteData = await getNote(noteId, { track: true });
    if (!this.noteData) {
      console.error("[NoteCanvas] Note not found:", noteId);
      this.containerElement.innerHTML = ""; // drop the loading indicator
      return;
    }

    // Ensure strokes array exists and is shared across modules.
    // Use Array.isArray so a non-array (e.g. an encrypted blob from a native client
    // that was synced without decryption) is treated as empty rather than iterated.
    if (!Array.isArray(this.noteData.strokes)) this.noteData.strokes = [];
    if (!Array.isArray(this.noteData.deletedStrokes)) this.noteData.deletedStrokes = [];
    if (!Array.isArray(this.noteData.media)) this.noteData.media = [];
    if (!Array.isArray(this.noteData.deletedMedia)) this.noteData.deletedMedia = [];
    if (!Array.isArray(this.noteData.deletedTasks)) this.noteData.deletedTasks = [];

    // Decided once per load: the editor is built for what the user may do
    const { canEdit, canManage } = await getNotebookPermissions(this.noteData.notebookId);
    this.permissions = { canEdit, canManage };
    this.readOnly = !canEdit;

    // Initialize pen presets: well-formed only (a shared note's presets were
    // written by another user), markers added for notes from before them
    this.penPresets = normalizePenPresets(this.noteData.penPresets);
    if (this.noteData.penPresets != null) this.noteData.penPresets = this.penPresets;

    // Set initial pen settings to match first preset
    this.currentPenWidth = this.penPresets[0].width;
    this.currentPenColorIndex = this.penPresets[0].colorIndex;
    this.currentPenType = this.penPresets[0].type || "pen";

    // Clear container and setup layout
    this.containerElement.innerHTML = "";
    this.containerElement.className = "note-canvas";
    this.containerElement.style.touchAction = "none"; // Prevent browser gestures

    // 1. Toolbar Container (Fixed height at top)
    const toolbarContainer = document.createElement("div");
    toolbarContainer.className = "note-canvas__toolbar-container";
    this.containerElement.appendChild(toolbarContainer);

    // 2. Scroller Container (Canvas Area - fills remaining space)
    const scrollerContainer = document.createElement("div");
    scrollerContainer.className = "note-canvas__scroller-container";
    scrollerContainer.style.position = "relative"; // Ensure positioning context for PDF controls
    this.containerElement.appendChild(scrollerContainer);

    // Fullscreen exit affordance (Nextcloud only). In fullscreen the options
    // menu is still reachable, but with the NC header gone this is the only
    // control that advertises a way back, so it must always be visible there.
    this._setupFullscreenExitButton(scrollerContainer);

    // Initialize scroller
    this.scroller = new VirtualScroller(scrollerContainer, {
      onScroll: this._onScroll,
      onViewportResize: this._onViewportResize,
      maxContentWidth: this.maxContentWidth,
    });

    // Get initial viewport dimensions
    const { width, height } = this.scroller.getViewportSize();

    // Build spatial index with bucket height = viewport height
    this.spatialIndex = new SpatialIndex(height || 800);
    this.spatialIndex.build(this.noteData.strokes);

    this.contentHeight = Math.max(this._contentBottom() + CONTENT_PADDING_BELOW, height);
    const contentWidth = this.maxContentWidth;

    // Initialize MediaManager. What the renderer keeps on an item (a bitmap, a
    // retry count) is not stored: one written before is dropped here, or a page
    // would start with its retries used up
    this.noteData.media = storedMedia(this.noteData.media);
    this.mediaManager = new MediaManager(noteId, this.noteData.media);
    this.mediaManager.setOnImageLoaded(() => this.renderer.forceRedraw());

    // Initialize MediaOverlay
    this.mediaOverlay = new MediaOverlay(this.scroller.getViewportElement(), {
      onDelete: (id) => this.deleteSelectedMedia(id),
      onCrop: (id) => this.cropSelectedMedia(id),
      onFitToPage: (id) => this.fitSelectedMediaToPage(id),
      onToFront: (id) => this.moveSelectedMediaToFront(id),
      onToBack: (id) => this.moveSelectedMediaToBack(id),
      onSelect: (id) => this._selectMediaById(id),
    });

    // Initialize SelectionOverlay (3-dot menu for lasso selection)
    this.selectionOverlay = new SelectionOverlay(this.scroller.getViewportElement(), {
      onCopy: () => this._copySelectedStrokes(),
      onMarkAsTask: () => this._markSelectedStrokesAsTask(),
      onTaskProperties: () => this._openTaskPropertiesDialog(this.selectedTaskId),
      onRemoveTask: () => this._removeTaskFromSelectedStrokes(),
      onDelete: () => this._deleteSelectedStrokes(),
    });

    // Initialize tasks array and task checkbox layer
    this.noteData.tasks = this.noteData.tasks || [];
    this.taskCheckboxLayer = new TaskCheckboxLayer(this.scroller.getViewportElement(), {
      onToggle: (taskId, checked) => this._toggleTask(taskId, checked),
      onCycleStatus: (taskId) => this._cycleTaskStatus(taskId),
      onTaskClick: (taskId) => this._selectTaskStrokes(taskId),
    });
    this.taskCheckboxLayer.setReadOnly(this.readOnly);

    // Initialize PDF Text Layer Manager (for text selection in PDFs)
    this.pdfTextLayerManager = new PdfTextLayerManager(
      this.scroller.getViewportElement(),
      this.mediaManager,
    );

    // Initialize renderer
    this.renderer = new CanvasRenderer(this.scroller.getViewportElement(), {
      maxContentWidth: this.maxContentWidth,
    });
    this.renderer.setData(this.noteData.strokes, this.noteData.background);
    this.renderer.setSpatialIndex(this.spatialIndex);
    this.renderer.setMediaManager(this.mediaManager);
    this.renderer.showA4PageBreaks =
      !this.noteData.pdfSource && !this.mediaManager.getItems().some((i) => i.type === "pdf-page");
    // The note's page format for its break lines (pdf_pages_design.md §8)
    this.renderer.pageFormat = this.noteData.pageFormat ?? null;
    this.renderer.setContentSize(contentWidth, this.contentHeight);
    this.renderer.resize(width, height);

    // Initialize stroke manager
    this.strokeManager = new StrokeManager(
      noteId,
      this.noteData.strokes,
      this.noteData.deletedStrokes,
    );
    this.strokeManager.readOnly = this.readOnly;
    // Every save stamps the user's edits with versions (noteVersions.js): what
    // the note holds now is the starting point
    this.versions = new NoteVersioner();
    this.versions.adopt(this.noteData);
    this.strokeManager.beforeSave = (what) => this._versionFields(what);
    // Tells the storage worker this editor may edit the note; it then keeps the
    // user's last changes even if the share turns view only meanwhile
    if (!this.readOnly) {
      this.strokeManager.worker?.postMessage({ type: "OPEN_FOR_EDITING", noteId });
    }

    // Initialize history manager for undo/redo
    this.historyManager = new HistoryManager({
      maxHistory: 50,
      onStateChange: (state) => {
        this.toolbar?.updateHistoryState?.(state);
      },
    });
    this.historyManager.setNoteCanvas(this);

    // Initialize the text layer (text boxes, WYSIWYG text editing)
    this.textEditorLayer = new TextLayer(this.scroller.getViewportElement(), scrollerContainer, {
      maxContentWidth: this.maxContentWidth,
      onContentChange: (html) => this._onTextContentChange(html),
      onHeightChange: (height) => this._onTextHeightChange(height),
      historyManager: this.historyManager,
      onTaskCreate: (taskId) => this._createTextTask(taskId),
      onTaskToggle: (taskId, checked) => this._toggleTask(taskId, checked),
      onTaskCycleStatus: (taskId) => this._cycleTaskStatus(taskId),
      onTaskProperties: (taskId) => this._openTaskPropertiesDialog(taskId),
      // Pasted or dropped images become page images (text_boxes_design.md §10)
      onImageInsert: (files, at) => this.insertImageFiles(files, at, { select: true }),
      getBackground: () => this.noteData?.background ?? "none",
      isTapCancelled: () => this._textTapCancelled,
      // While an image is selected a press is for it: drag it, or deselect it
      isCanvasBusy: () => Boolean(this.selectedMediaId),
    });
    this.textEditorLayer.init(this.noteData.content || "");
    this._placeBoxesByShifts();
    if (this.readOnly) this.textEditorLayer.setReadOnly(true);

    // While the note is open a sync or a collaborator can change its text: every
    // save names the stored text it replaces, and text stored by someone else is
    // merged into the editor rather than overwritten (liveText.js)
    this.liveText = new LiveText({
      initial: this.noteData.content || "",
      write: (html, expected) => this._writeText(html, expected),
      read: () => this._readStoredText(),
      getEditorText: () => this.textEditorLayer.getContent(),
      setEditorText: (html) => this._adoptText(html),
      mergeText: (texts) => this._mergeTextOffThread(texts),
    });
    // Answers to text requests (saves, reads) come back from the storage worker
    this._textWorker = this.strokeManager.worker ?? null;
    this._textWorker?.addEventListener("message", this._onWorkerMessage);
    this.textEditorLayer.setContentHeight(this.contentHeight);

    // Render text task checkboxes if any exist. Deferred to allow editor to initialize.
    this._renderTasksTimeout = setTimeout(() => {
      this.textEditorLayer.renderTaskCheckboxes(this.noteData.tasks);
    }, 0);

    // Set content size in scroller
    this.scroller.setContentSize(contentWidth, this.contentHeight);

    // Initial render
    this.renderer.render(0, height);
    this._updateTaskCheckboxes();

    // Set up event listeners
    this._setupEventListeners();

    // Initialize input handler
    this.inputHandler = new InputHandler(
      this.scroller.getViewportElement(),
      {
        getZoom: () => this.zoomScale,
        getScroll: () => ({
          left: this.scroller.getScrollLeft(),
          top: this.scroller.getScrollTop(),
        }),
        getRect: () => this.scroller.getViewportElement().getBoundingClientRect(),
        getOffset: () => {
          const viewportWidth = this.scroller.getViewportSize().width;
          const contentWidth = this.maxContentWidth;
          const scaledContentWidth = contentWidth * this.zoomScale;

          if (scaledContentWidth < viewportWidth) {
            return { x: (viewportWidth - scaledContentWidth) / 2, y: 0 };
          }
          return { x: 0, y: 0 };
        },
      },
      {
        onStrokeStart: this._onStrokeStart,
        onStrokeMove: this._onStrokeMove,
        onStrokeEnd: this._onStrokeEnd,
      },
    );

    // Create Toolbar
    this.toolbarContainer = toolbarContainer;
    this._createToolbar();

    // Highlight search terms if provided
    if (this.activeSearchQuery) {
      this._highlightSearchTerms(this.activeSearchQuery);
    }

    this.isInitialized = true;
    this._startLiveRefresh();
    this._renderPdfControls();
    await this._initNavigator(taskId);
    this._initSoundDialog();

    // Expose for debugging
    window.__noteCanvas = this;
  }

  /**
   * Build the toolbar for what the user may currently do with this note.
   * @private
   */
  _createToolbar() {
    this.toolbar = new NoteToolbar(
      this.toolbarContainer,
      (mode) => {
        this._setMode(mode);
      },
      {
        penPresets: this.penPresets,
        canEdit: this.permissions.canEdit,
        canManage: this.permissions.canManage,
        onPresetChange: async (updatedPresets) => {
          this.penPresets = updatedPresets;
          this.noteData.penPresets = updatedPresets;
          this.strokeManager.savePresets(updatedPresets);
        },
        onPenSettingsChange: ({ width, colorIndex, type }) => {
          this.currentPenWidth = width;
          this.currentPenColorIndex = colorIndex;
          this.currentPenType = type;
        },
        getBackground: () => this.noteData.background || "none",
        // Whitespace-only text counts as nothing to show: it would open a
        // dialog that looks empty and broken rather than informative.
        getRecognizedText: () => this._getRecognition()?.fullText?.trim() || null,
        onOptionsChange: async (action) => {
          if (action.type === "background") {
            this.noteData.background = action.value;
            this.renderer.background = action.value;
            this.renderer.forceRedraw();
            await updateNote(this.noteId, {
              background: action.value,
              modified: Date.now(),
              ...this._versionFields("background"),
            });
          } else if (action.type === "export-pdf") {
            await this._exportPdf();
          } else if (action.type === "recognize-now") {
            await this._recognizeNow();
          } else if (action.type === "show-recognized-text") {
            showRecognizedTextModal(this._getRecognition());
          } else if (action.type === "toggle-fullscreen") {
            await toggleFullscreen();
          } else if (action.type === "delete") {
            const confirmed = await showConfirmDialog(
              "Delete Note",
              "Are you sure you want to delete this note?",
              "Delete",
              "btn-danger",
            );
            if (confirmed) {
              await deleteNote(this.noteId);
              navigateTo("overview");
            }
          }
        },
        onAction: (action) => {
          if (action === "insert-image") this.insertImage("picker");
          if (action === "insert-camera") this.insertImage("camera");
          if (action === "insert-pdf") this.insertPdf();
          if (action === "insert-space") this._setMode("insert-space");
        },
        onUndo: () => this.undo(),
        onRedo: () => this.redo(),
        scratchOutEnabled: this.scratchOutEnabled,
        onScratchOutChange: (enabled) => {
          this.scratchOutEnabled = enabled;
          setScratchOutEnabled(enabled);
        },
        onEraserSettingsChange: ({ eraserMode, eraserSize, eraserHighlighterOnly }) => {
          if (eraserMode !== undefined) {
            this.eraserMode = eraserMode;
            this.toolbar.updateEraserIcon(eraserMode);
          }
          if (eraserSize !== undefined) this.eraserSize = eraserSize;
          if (eraserHighlighterOnly !== undefined)
            this.eraserHighlighterOnly = eraserHighlighterOnly;
        },
      },
    );
    this.toolbar.updateMode(this.mode);
    this.toolbar.setPenSettings({
      width: this.currentPenWidth,
      colorIndex: this.currentPenColorIndex,
      type: this.currentPenType,
    });
  }

  /**
   * The share this note belongs to ended while it is open: stop accepting
   * changes and say why. What was typed since the last save is lost (nothing can
   * be saved into a share that is gone).
   * @private
   */
  async _onShareEnded(event) {
    if (!this._concernsOpenEditableNote(event)) return;
    if (this.recordingManager?.isRecording()) {
      const noteId = this.noteId;
      await this._finishRecording();
      if (this.noteId !== noteId || this.readOnly) return;
    }
    this._becomeReadOnly(t("sharing.ended.noticeClean"));
  }

  /** A running recording stopped and saved, before the editor turns read-only. @private */
  _finishRecording() {
    return (this.recordingManager?.finishRecording() ?? Promise.resolve()).catch((e) =>
      console.error("[NoteCanvas] Saving the recording before turning read-only failed:", e),
    );
  }

  /**
   * The owner made the share this note belongs to view only while it is open.
   * What the user typed is stored first: on this device it is kept (the editor
   * opened the note with the right to edit, see StorageWorker), and the next sync
   * lists it as changes the share no longer accepts, with the choice to discard
   * them. On the Nextcloud app build there is no local copy to keep it in.
   * @private
   */
  async _onAccessReduced(event) {
    if (!this._concernsOpenEditableNote(event)) return;
    const noteId = this.noteId;
    await this._finishRecording();
    await this.flushPendingSaves().catch((e) =>
      console.error("[NoteCanvas] Saving before turning read-only failed:", e),
    );
    if (this.noteId !== noteId || this.readOnly) return;
    this._becomeReadOnly(
      t(_IS_NEXTCLOUD ? "sharing.reduced.noticeOnline" : "sharing.reduced.notice"),
    );
  }

  /** Whether a share event is about the note open here, and it is still editable. @private */
  _concernsOpenEditableNote(event) {
    const notebookId = event?.detail?.notebookId;
    return Boolean(this.noteData && !this.readOnly && notebookId === this.noteData.notebookId);
  }

  /**
   * Stop accepting changes and say why.
   * @param {string} message
   * @private
   */
  _becomeReadOnly(message) {
    // A stroke, erase or drag under way would otherwise finish on screen only
    this._cancelActiveGesture();
    this._cancelMediaDrag();
    this.permissions = { canEdit: false, canManage: false };
    this.readOnly = true;
    this._setMode("pan");
    this.strokeManager.readOnly = true;
    this.taskCheckboxLayer?.setReadOnly(true);
    this.textEditorLayer?.setReadOnly(true);
    if (this.recordingManager) {
      this.recordingManager.readOnly = true;
      this.soundDialog?.refresh?.();
    }
    this._renderPdfControls(); // removes the PDF button
    this.toolbar?.destroy();
    this._createToolbar();
    this._showReadOnlyBanner(message);
  }

  /** @private */
  _showReadOnlyBanner(message) {
    const scrollerContainer = this.containerElement.querySelector(
      ".note-canvas__scroller-container",
    );
    if (!scrollerContainer) return;
    const banner = document.createElement("div");
    banner.className = "note-canvas__share-ended";
    banner.setAttribute("role", "status");
    banner.textContent = message;
    const dismiss = document.createElement("button");
    dismiss.className = "btn-secondary";
    dismiss.textContent = t("sharing.ended.dismiss");
    dismiss.addEventListener("click", () => banner.remove());
    banner.appendChild(dismiss);
    scrollerContainer.appendChild(banner);
  }

  /**
   * Insert an image into the note
   * @param {string} source - 'picker' or 'camera'
   */
  async insertImage(source = "picker") {
    if (this.readOnly) return;
    // Registered so destroy() can await it. Tracked as a set because several
    // inserts can legitimately overlap (the user picks again while the first is
    // still encoding), and each must be awaited independently.
    const run = this._insertImage(source);
    this._pendingImageInserts.add(run);
    try {
      return await run;
    } finally {
      this._pendingImageInserts.delete(run);
    }
  }

  /**
   * Body of insertImage — see insertImage() for the tracking wrapper.
   * @param {string} source - 'picker' or 'camera'
   * @private
   */
  async _insertImage(source = "picker") {
    // Capture viewport position BEFORE opening the file dialog.
    // The browser can reset scroll position while the OS dialog is open.
    const center = this._getImageInsertCenter();

    let files = [];
    try {
      if (source === "camera") {
        let file = null;
        try {
          file = await captureFromCamera();
        } catch (cameraError) {
          // Tell the user why nothing happened. Silently returning here is what
          // made an insecure-origin client look broken: no prompt, no preview,
          // no error — the button simply did nothing.
          console.error("[NoteCanvas] Camera capture unavailable:", cameraError);
          await showAlertDialog(t("canvas.camera.errorTitle"), cameraError.message);
          return;
        }
        if (file) files = [file];
      } else {
        files = await pickImages(true);
      }
    } catch (error) {
      console.error("[NoteCanvas] Failed to insert image:", error);
      return;
    }

    await this._insertImageFiles(files, { center }, { skipProcessing: source === "camera" });
  }

  /**
   * The viewport centre in content coordinates, where an inserted image goes.
   * The centering offset must be accounted for (canvas is centered when
   * narrower than the viewport — scrollLeft alone gives the wrong content X).
   * @private
   */
  _getImageInsertCenter() {
    const scrollLeft = this.scroller.getScrollLeft();
    const scrollTop = this.scroller.getScrollTop();
    const { width: viewportWidth, height: viewportHeight } = this.scroller.getViewportSize();
    const scaledContentWidth = this.maxContentWidth * this.zoomScale;
    const offsetX =
      scaledContentWidth < viewportWidth ? (viewportWidth - scaledContentWidth) / 2 : 0;
    return {
      x: (scrollLeft + viewportWidth / 2 - offsetX) / this.zoomScale,
      y: (scrollTop + viewportHeight / 2) / this.zoomScale,
    };
  }

  /**
   * Insert image files as page images, as the insert button does: the text
   * mode's paste and drop come here too (text_boxes_design.md §10), so a pasted
   * picture can be moved, resized and cropped instead of sitting in the text.
   * @param {File[]} files
   * @param {{x: number, y: number}} [at] - Top-left corner of the first image in
   *   content coordinates; omitted, the images are centred in the viewport
   * @param {{select?: boolean}} [options] - select: select the last inserted image
   * @returns {Promise<void>}
   */
  async insertImageFiles(files, at = null, { select = false } = {}) {
    if (this.readOnly || !files?.length) return;
    const run = this._insertImageFiles(files, at ? { topLeft: at } : {}, { select });
    this._pendingImageInserts.add(run);
    try {
      return await run;
    } finally {
      this._pendingImageInserts.delete(run);
    }
  }

  /**
   * Insert already chosen files: placeholders first, then encode and store.
   * @param {File[]} files
   * @param {{center?: {x: number, y: number}, topLeft?: {x: number, y: number}}} place -
   *   where the images go: centred on `center`, or with the first image's
   *   top-left corner at `topLeft`; neither, the viewport centre
   * @param {{select?: boolean, skipProcessing?: boolean}} [options] -
   *   skipProcessing: store already-cropped/encoded files (e.g. camera captures)
   *   directly without a redundant resize/compress round-trip
   * @private
   */
  async _insertImageFiles(files, place = {}, { select = false, skipProcessing = false } = {}) {
    // Declared outside the try so the catch can clean up exactly the
    // placeholders this call created, and nothing a concurrent insert owns.
    const placeholderIds = [];
    try {
      if (files.length === 0) {
        return;
      }
      const topLeft = place.topLeft ?? null;
      const { x: centerX, y: centerY } = place.center ?? this._getImageInsertCenter();

      // Show a placeholder for every file up front, before any encoding or
      // storage work. processImageFile alone is three canvas decode/re-encode
      // round-trips on a multi-megapixel photo, and on a slow device the canvas
      // would otherwise sit unchanged for seconds after the camera dialog
      // closes, with no sign the insert is happening.
      //
      // Added synchronously, with a provisional size: nothing may be awaited
      // between the dialog closing and the placeholder appearing, or the blank
      // gap this fixes just gets shorter instead of going away.
      const placeholders = files.map((_file, i) => {
        const item = {
          id: generateId(),
          type: "image",
          pending: true,
          // Offset slightly
          x: (topLeft ? topLeft.x : centerX - PLACEHOLDER_WIDTH / 4) + i * 20,
          y: (topLeft ? topLeft.y : centerY - PLACEHOLDER_HEIGHT / 4) + i * 20,
          width: PLACEHOLDER_WIDTH / 2, // Insert at 50% scale initially
          height: PLACEHOLDER_HEIGHT / 2,
          rotation: 0,
        };
        this.mediaManager.addItem(item);
        placeholderIds.push(item.id);
        return item;
      });

      if (placeholders.length > 0) {
        this.renderer?.forceRedraw();
        this.renderer?.startPendingMediaAnimation();
      }

      // Refine each placeholder to the photo's real aspect ratio as soon as the
      // dimensions can be read — much cheaper than the full resize/compress
      // pipeline, so the box stops being a guess long before the image lands.
      // Fire-and-forget: a slow or failed read must not hold up the insert, and
      // the final geometry is applied by resolvePendingItem regardless.
      for (let i = 0; i < files.length; i++) {
        const placeholderId = placeholders[i].id;
        this._readImageSize(files[i])
          .then(({ width, height }) => {
            const item = this.mediaManager?.getItems().find((it) => it.id === placeholderId);
            // Already resolved (or removed) — its real geometry is set.
            if (!item?.pending) return;
            // Re-centre on the placeholder's CURRENT box rather than on the
            // centerX/centerY captured before the dialog opened: those are stale
            // if the user scrolled or zoomed while the camera was open, and
            // reusing them would make the placeholder jump across the canvas.
            // Keeping the centre fixed means only the aspect ratio visibly
            // changes, which is all this refinement is for.
            // Placed at a point (paste, drop): the top-left corner stays there.
            const newWidth = width / 2;
            const newHeight = height / 2;
            this.mediaManager.updateItem(placeholderId, {
              x: topLeft ? item.x : item.x + (item.width - newWidth) / 2,
              y: topLeft ? item.y : item.y + (item.height - newHeight) / 2,
              width: newWidth,
              height: newHeight,
            });
            this.renderer?.forceRedraw();
          })
          .catch(() => {
            // Keep the provisional box; resolvePendingItem sets the real size.
          });
      }

      const insertedItems = [];

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const placeholder = placeholders[i];

        try {
          let blob;
          let width;
          let height;

          if (skipProcessing) {
            try {
              const size = await this._readImageSize(file);
              blob = file;
              width = size.width;
              height = size.height;
            } catch (_sizeErr) {
              // Fall back to full processing if dimensions cannot be read directly
            }
          }

          if (!blob) {
            const processed = await processImageFile(file);
            width = processed.width;
            height = processed.height;

            // Convert DataURL to Blob for storage.
            // NC CSP blocks fetch() on data: URLs, so use direct base64 decode there.
            // On native (Android/desktop WebView) the CSP likewise blocks data:
            // fetches, so falling back to base64 decode is the normal, successful
            // path — log at debug level rather than warning so it does not look
            // like a failure in the session logs.
            if (!_IS_NEXTCLOUD) {
              try {
                const res = await fetch(processed.dataUrl);
                blob = await res.blob();
              } catch (fetchErr) {
                console.log("[NoteCanvas] fetch(dataUrl) blocked, using base64 fallback", fetchErr);
              }
            }
            if (!blob) {
              const arr = processed.dataUrl.split(",");
              const mime = arr[0].match(/:(.*?);/)[1];
              const bstr = atob(arr[1]);
              let n = bstr.length;
              const u8arr = new Uint8Array(n);
              while (n--) u8arr[n] = bstr.charCodeAt(n);
              blob = new Blob([u8arr], { type: mime });
            }
          }

          const fileId = await saveFile(blob);

          // Resolve by id, not by the captured reference: a _saveMediaChanges
          // triggered elsewhere during the awaits above replaces the item array
          // with fresh copies, orphaning `placeholder`.
          const resolved = this.mediaManager.resolvePendingItem(placeholder.id, fileId, {
            width: width / 2,
            height: height / 2,
          });

          // The placeholder is gone (note closed, or the insert was undone) —
          // the file is already stored, and orphan cleanup will collect it.
          if (!resolved) continue;
          if (topLeft)
            this._anchorInsertedImage(placeholder.id, topLeft.x + i * 20, topLeft.y + i * 20);

          insertedItems.push(this.mediaManager.getItems().find((it) => it.id === placeholder.id));
          this.renderer?.forceRedraw();

          // Persist this image as soon as it lands, rather than only after the
          // whole batch. With several files each one is otherwise at risk for
          // the entire duration of the remaining encodes — a close (or a crash)
          // partway through would lose every image already decoded.
          // Coalescing makes the extra calls cheap: they collapse into the
          // in-flight runner's single trailing pass.
          await this._saveMediaChanges();
        } catch (err) {
          console.error(`[NoteCanvas] Error processing file ${file.name}:`, err);
          // Drop the placeholder so a failed insert does not leave a spinner
          // running forever over an image that will never arrive.
          this.mediaManager.removeItem(placeholder.id);
          this.renderer?.forceRedraw();
        }
      }

      // Stop the spinner promptly rather than waiting for the loop to notice on
      // its next frame — but only if no other insert is still in flight, since
      // the loop is shared by every pending placeholder on the canvas.
      this._stopPendingAnimationIfIdle();

      // Save changes
      await this._saveMediaChanges();
      // destroy() may have run during the await (slow upload) — guard the renderer.
      this.renderer?.forceRedraw();

      // Record undo command for inserted images
      if (insertedItems.length > 0) {
        this.historyManager?.push(new InsertMediaCommand(insertedItems));
        if (select && this.mediaManager) this._selectMediaById(insertedItems.at(-1).id);
        // First-ever image insert on this device: explain how to re-select an
        // image afterward. Images are canvas-drawn (no per-image DOM node to
        // point an arrow at), so this callout is shown centered with no arrow
        // (target: null).
        const firstImage = getHelpContent().firstImage;
        startHelpTour(
          HELP_IDS.FIRST_IMAGE,
          [{ target: null, title: firstImage.title, body: firstImage.body }],
          getHelpLabels(),
        );
      }
    } catch (error) {
      console.error("[NoteCanvas] Failed to insert image:", error);
      // Never leave a placeholder (and its animation loop) behind on an
      // unexpected failure — it would spin indefinitely over an image that is
      // never coming. Scoped to this call's own placeholders so a concurrent
      // insert that is still working is not torn down with it.
      //
      // _clearPendingMedia removes only items still flagged `pending`: by the
      // time a failure reaches here (e.g. the trailing _saveMediaChanges threw)
      // some placeholders may already have resolved into real images, and
      // deleting those would discard successfully inserted photos.
      this._clearPendingMedia(placeholderIds);
    }
  }

  /**
   * Put a resolved image's top-left corner at a point, kept on the page
   * horizontally (resolving keeps the placeholder's centre, which suits an
   * image centred in the viewport but not one placed at the caret).
   * @private
   */
  _anchorInsertedImage(id, x, y) {
    const item = this.mediaManager?.getItems().find((it) => it.id === id);
    if (!item) return;
    this.mediaManager.updateItem(id, {
      x: Math.max(0, Math.min(x, this.maxContentWidth - item.width)),
      y: Math.max(0, y),
    });
  }

  /**
   * Remove still-pending media placeholders and stop the spinner if none remain.
   *
   * Only items that are still `pending` are removed. An id whose placeholder has
   * already been resolved into a real image is left alone — its file is stored
   * and referenced, so removing it here would silently discard a successful
   * insert (this runs from insertImage's catch, which can be reached after some
   * of the batch has already succeeded).
   * @param {string[]} ids - Placeholder item IDs to remove
   * @private
   */
  _clearPendingMedia(ids) {
    if (!this.mediaManager || !ids?.length) return;
    let removed = 0;
    for (const id of ids) {
      if (this.mediaManager.getItems().some((i) => i.id === id && i.pending)) {
        this.mediaManager.removeItem(id);
        removed++;
      }
    }
    this._stopPendingAnimationIfIdle();
    if (removed > 0) this.renderer?.forceRedraw();
  }

  /**
   * Stop the placeholder spinner loop, unless another insert still has one.
   * @private
   */
  _stopPendingAnimationIfIdle() {
    if (this.mediaManager?.getItems().some((i) => i.pending)) return;
    this.renderer?.stopPendingMediaAnimation();
  }

  /**
   * Read an image file's natural dimensions without re-encoding it.
   *
   * Used to size the insert placeholder before the (much slower) resize/compress
   * pipeline runs. createImageBitmap decodes off the main thread where
   * available; the Image fallback covers WebViews that lack it.
   *
   * Bounded by a timeout: this runs before the placeholder appears, so it must
   * never be what blocks the insert. A decoder that neither loads nor errors on
   * a malformed file would otherwise stall the whole operation indefinitely —
   * callers fall back to a default size and the real geometry is applied when
   * processing completes.
   * @param {File|Blob} file
   * @returns {Promise<{width:number,height:number}>}
   * @private
   */
  async _readImageSize(file) {
    // The timer is cleared once the race settles. Left running, a fast decode
    // still holds a 3s timer that keeps this closure (and the File) alive and
    // then rejects into an already-settled race — harmless, but it accumulates
    // across a multi-file insert.
    const withTimeout = (promise) => {
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Image size read timed out")),
          IMAGE_SIZE_READ_TIMEOUT,
        );
      });
      return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    };

    if (typeof createImageBitmap === "function") {
      const bitmap = await withTimeout(createImageBitmap(file));
      const size = { width: bitmap.width, height: bitmap.height };
      bitmap.close?.();
      return size;
    }

    const url = URL.createObjectURL(file);
    try {
      return await withTimeout(
        new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
          img.onerror = () => reject(new Error("Failed to read image dimensions"));
          img.src = url;
        }),
      );
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /**
   * Insert a PDF (pdf_pages_design.md §5.2): into a note without pages, the first
   * import as always (all pages, no dialog); into a note with pages, pages of
   * another PDF, chosen, after the page in view.
   */
  async insertPdf() {
    if (this.readOnly || !this.noteData) return;
    const inView = this._pageButtonPage ?? this.pagesInOrder().at(-1) ?? null;
    await this.addPdfPagesFromPicker(inView ? { after: inView.id } : "end");
  }

  /** The note's page items, top to bottom. */
  pagesInOrder() {
    return currentPages(this);
  }

  /**
   * Pick a PDF and add pages of it at a target (§5.2). A note without pages
   * takes all of them, as the first import always did; otherwise the user
   * chooses which, and may change the target.
   * @param {"start"|"end"|{after: string}} target
   */
  async addPdfPagesFromPicker(target) {
    if (await refusedBeforeAsking(this)) return undefined;
    const file = await this._pickPdfFile();
    if (!file) return undefined;
    if (this.pagesInOrder().length === 0) return this.addPdfPages(file, null, "end");
    let doc = null;
    let choice = null;
    try {
      doc = await openPdfFile(file);
      choice = await choosePdfPages(doc, this.pagesInOrder(), target);
    } catch (error) {
      console.error("[NoteCanvas] Reading the PDF failed:", error);
      await showAlertDialog(t("canvas.pdf.importError"), error.message);
      return undefined;
    } finally {
      doc?.destroy?.();
    }
    if (!choice) return undefined;
    return this.addPdfPages(file, choice.selection, choice.target);
  }

  /**
   * Add pages of a PDF file (§5.2): the single entry for the first import,
   * added pages and the Android share target. The file is stored whole; the
   * chosen pages become page items as wide as the content, put in place by
   * the layout change.
   * @param {Blob} file
   * @param {number[]|null} pageSelection - 1-based pages; all when null
   * @param {"start"|"end"|{after: string}} target
   */
  async addPdfPages(file, pageSelection, target) {
    // Closing the note waits for the import (destroy), from whichever entry it came
    const running = runPageOperation(this, async () => {
      const progress = showProgressDialog(t("canvas.pdf.importProgressTitle"));
      try {
        const { pages } = await importPdf(file, (phase, current, total) => {
          if (phase === "upload") progress.update(1, 1, t("canvas.pdf.importProgressUpload"));
          else
            progress.update(current, total, t("canvas.pdf.importProgressPage", { current, total }));
        });
        // Closed meanwhile: nothing to add the pages to
        if (!this.noteData || !this.mediaManager) return undefined;
        const items = pdfPageItems(pages, pageSelection, this.maxContentWidth || 1200);
        if (items.length === 0) return undefined;
        const command = insertPages(this, items, target, {
          // The insert's own media save uploads the file: its progress shows here
          onProgress: (current, total) => {
            // The last two steps are the note-JSON save and the orphan cleanup
            const finalizing = current > total - 2;
            progress.update(
              current,
              total,
              finalizing
                ? t("canvas.pdf.importProgressFinalizing")
                : t("canvas.pdf.importProgressSaving", { current, total }),
            );
          },
        });
        await this._mediaSaveRunning;
        return command;
      } catch (error) {
        console.error("[NoteCanvas] Failed to add PDF pages:", error);
        await showAlertDialog(t("canvas.pdf.importError"), error.message);
        return undefined;
      } finally {
        progress.close();
      }
    });
    this._pendingPdfImport = running;
    try {
      return await running;
    } finally {
      if (this._pendingPdfImport === running) this._pendingPdfImport = null;
    }
  }

  /** Insert a blank page at a target, its format chosen in a dialog (§6). */
  async insertBlankPageWithDialog(target) {
    const pages = this.pagesInOrder();
    if (pages.length === 0) return undefined;
    if (await refusedBeforeAsking(this)) return undefined;
    const neighbour =
      target === "start"
        ? pages[0]
        : target === "end"
          ? pages.at(-1)
          : (pages.find((p) => p.id === target?.after) ?? pages.at(-1));
    const format = await chooseBlankFormat(proposedFormat(neighbour, this.noteData?.pageFormat));
    if (!format) return undefined;
    return this.insertBlankPage(target, format);
  }

  /** The Pages dialog, with the page in view selected (§5.1). */
  openPagesDialog(pageId = null) {
    if (this.readOnly || this.pagesInOrder().length === 0) return null;
    return openPagesDialog(this, pageId);
  }

  /** A short message over the canvas (§4.4). */
  _showPageNotice(text) {
    showPageNotice(this._pageNoticeContainer(), text);
  }

  /**
   * The floating page button (pdf_pages_design.md §5.1), when the note has pages
   * (blank ones included) and may be edited.
   * @private
   */
  _renderPdfControls() {
    renderPageButton(this);
    // Called whenever the pages changed (an undo by shortcut too): shown at
    // once, not after the sync that follows a page operation
    refreshPagesDialog();
    // The first time a note shows the page button on this device: what it does
    const button = this._pdfControlsEl?.querySelector("button");
    if (button) {
      const pages = getHelpContent().firstPages;
      startHelpTour(
        HELP_IDS.FIRST_PAGES,
        [{ target: button, title: pages.title, body: pages.body }],
        getHelpLabels(),
      );
    }
  }

  /**
   * Update position of PDF controls to stick to the first page
   * @private
   */
  /**
   * Scroll/zoom values shared by every per-frame overlay update.
   *
   * The six _update* methods called from the scroll RAF each used to re-read
   * scroll offsets and viewport size from the scroller and recompute the same
   * centering offset. Reading them once per frame and threading the result
   * through removes that repetition (and the repeated layout reads behind it).
   * @private
   * @returns {{scrollLeft:number, scrollTop:number, viewportWidth:number,
   *   viewportHeight:number, offsetX:number, zoom:number}}
   */
  _getFrameContext() {
    const scrollLeft = this.scroller.getScrollLeft();
    const scrollTop = this.scroller.getScrollTop();
    const { width: viewportWidth, height: viewportHeight } = this.scroller.getViewportSize();
    const scaledContentWidth = this.maxContentWidth * this.zoomScale;
    const offsetX =
      scaledContentWidth < viewportWidth ? (viewportWidth - scaledContentWidth) / 2 : 0;
    return {
      scrollLeft,
      scrollTop,
      viewportWidth,
      viewportHeight,
      offsetX,
      zoom: this.zoomScale,
    };
  }

  /**
   * The topmost PDF page, cached against MediaManager.version.
   *
   * Previously recomputed on every scroll frame via a filter over all media
   * items — a full array allocation per frame on a long PDF, for a value that
   * only changes when media does.
   * @private
   * @returns {Object|null}
   */
  _getFirstPdfPage() {
    const version = this.mediaManager?.version ?? -1;
    if (this._firstPdfPageVersion === version) return this._firstPdfPageCache;

    let firstPage = null;
    for (const item of this.mediaManager?.getItems() || []) {
      if (item.type !== "pdf-page") continue;
      if (!firstPage || item.y < firstPage.y) firstPage = item;
    }
    this._firstPdfPageCache = firstPage;
    this._firstPdfPageVersion = version;
    return firstPage;
  }

  _updatePdfControlsPosition(frame = null) {
    updatePageButton(this, frame);
  }

  /**
   * The page menu for the page in view (§5.1).
   * @private
   */
  _showPdfOptions(x, y) {
    if (this.readOnly) return;
    showPageMenu(this, this._pageButtonPage ?? this.pagesInOrder()[0] ?? null, x, y);
  }

  /**
   * Pick a PDF file from the file system
   * @private
   */
  _pickPdfFile() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = "application/pdf";
      let settled = false;
      const done = (file) => {
        if (settled) return;
        settled = true;
        window.removeEventListener("focus", onFocus);
        resolve(file ?? null);
      };
      // Fallback for platforms that fire neither cancel nor change on dismiss:
      // resolve null on the next window focus after the picker closes.
      const onFocus = () => setTimeout(() => done(null), 300);
      window.addEventListener("focus", onFocus);
      input.onchange = (e) => done(e.target.files?.[0]);
      input.oncancel = () => done(null);
      input.click();
    });
  }

  /**
   * The note's recognition result, decoded.
   *
   * Older notes stored it as a JSON string rather than an object. Parsing is
   * cached back onto noteData so a note in that shape is decoded once rather
   * than on every keystroke of a search — both search paths call this, and one
   * of them previously re-parsed the string every time.
   *
   * @private
   * @returns {Object|null}
   */
  _getRecognition() {
    const recognition = this.noteData?.recognition;
    if (typeof recognition !== "string") return recognition ?? null;

    try {
      const parsed = JSON.parse(recognition);
      this.noteData.recognition = parsed;
      return parsed;
    } catch (_e) {
      return null;
    }
  }

  /**
   * Highlight search terms in the note
   * @private
   * @param {string} query
   */
  _highlightSearchTerms(query) {
    // An empty query matches everything, which in region mode would paint every
    // band on the note — indistinguishable from the recognition bands leaking
    // onto the live canvas. Clear instead.
    if (!query || !String(query).trim()) {
      this.renderer?.setHighlights([]);
      this.textEditorLayer?.highlightSearchTerms("");
      this.pdfTextLayerManager?.highlightSearchTerms("");
      return;
    }

    // Highlight recognized handwriting strokes on the canvas
    const recognition = this._getRecognition();

    if (recognition?.words && Array.isArray(recognition.words)) {
      const regex = searchRegex(query);

      const rects = [];

      // Words with exact geometry — the Windows sidecar — draw as boxes. Several
      // box shapes exist in stored data, so each field is read from whichever
      // form the word carries.
      for (const word of recognition.words) {
        // A word localized to a band has no box; it is drawn below instead.
        if (!word?.text || word.yRange) continue;

        regex.lastIndex = 0;
        if (!regex.test(word.text)) continue;

        const box = word.boundingRect || word.boundingBox || word.rect;
        if (!box) continue;

        const x = box.x !== undefined ? box.x : box.left;
        const y = box.y !== undefined ? box.y : box.top;
        const w = box.width !== undefined ? box.width : box.w;
        const h = box.height !== undefined ? box.height : box.h;

        if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
          rects.push({ x, y, w, h });
        }
      }

      // Band-localized words have no box; they highlight as full-width bands.
      for (const band of collectHighlightBands(recognition.words, regex)) {
        rects.push({ x: 0, y: band.y, w: this.maxContentWidth, h: band.h, band: true });
      }

      if (this.renderer) {
        this.renderer.setHighlights(rects);
      }
    } else {
      // No recognition to match against — drop any highlights from a previous
      // query rather than leaving them on screen.
      this.renderer?.setHighlights([]);
    }

    // Highlight in text editor layer
    if (this.textEditorLayer) {
      this.textEditorLayer.highlightSearchTerms(query);
    }

    // Highlight in PDF text layers
    if (this.pdfTextLayerManager) {
      this.pdfTextLayerManager.highlightSearchTerms(query);
    }
  }

  /**
   * The navigator's chapters: the outline of the note's first PDF, mapped onto
   * the pages of that file where they are now. Run again when the pages move
   * (a take-in that changes the media), or the chapters point at old places.
   * @private
   */
  async _loadPdfOutline() {
    this._pdfOutline = null;
    const mediaItems = this.mediaManager?.getItems() ?? [];
    if (pagesInOrder(mediaItems).length > 0) {
      // One outline: the note's first PDF's, mapped onto the pages of that file
      const fileId = outlineFileId(this.noteData, mediaItems);
      if (fileId) {
        try {
          const outline = await getPdfOutline(fileId);
          if (outline.length > 0) {
            // Map outline entries to precise content Y positions
            const mappedEntries = await Promise.all(
              outline.map(async (entry) => {
                const pageItem = pageItemFor(mediaItems, fileId, entry.pageIndex);
                if (!pageItem) return null;

                // If destY is available, compute precise position within the page
                if (entry.destY != null) {
                  try {
                    const page = await loadPdfPage(pageItem.fileId, pageItem.pageIndex);
                    const viewport = page.getViewport({ scale: 1.0 });
                    const displayScale = pageItem.width / viewport.width;
                    // destY is in PDF coords (from bottom), convert to top-down
                    const pdfY = viewport.height - entry.destY;
                    const contentY = pageItem.y + pdfY * displayScale;
                    return { y: contentY, label: entry.title };
                  } catch (_e) {
                    return { y: pageItem.y, label: entry.title };
                  }
                }
                return { y: pageItem.y, label: entry.title };
              }),
            );
            this._pdfOutline = mappedEntries.filter(Boolean);
          }
        } catch (_e) {
          // Outline not available
        }
      }
    }
  }

  /**
   * Scroll to a content position: to the viewport's top, or its middle.
   * @private
   */
  _scrollToContent(contentY, { toTop = false } = {}) {
    if (!this.scroller) return;
    const viewportHeight = this.scroller.getViewportSize().height / this.scroller.zoomScale;
    const targetScrollY = Math.max(0, toTop ? contentY : contentY - viewportHeight / 2);

    // Ensure canvas is large enough to scroll to this position
    if (targetScrollY + viewportHeight > this.contentHeight) {
      this._expandCanvas(targetScrollY + viewportHeight - this.contentHeight + 500);
      // Force reflow
      this.scroller.container.offsetHeight;
    }

    this.scroller.scrollTo(0, targetScrollY, false);
  }

  /** Scroll to a page's top (a double click in the Pages dialog, §5.1). */
  goToPage(id) {
    const page = this.pagesInOrder().find((p) => p.id === id);
    if (page) this._scrollToContent(page.y, { toTop: true });
  }

  /**
   * Initialize the note navigator widget.
   * @private
   * @param {string|null} autoNavigateTaskId - Task ID to scroll to on load
   */
  async _initNavigator(autoNavigateTaskId = null) {
    const scrollerContainer = this.containerElement.querySelector(
      ".note-canvas__scroller-container",
    );
    if (!scrollerContainer) return;

    this.navigator = new NoteNavigator(scrollerContainer, {
      onNavigate: (contentY, subjectKey, item) => {
        if (!this.scroller) return;
        this._scrollToContent(contentY, {
          toTop: subjectKey === "pdf-page" || subjectKey === "pdf-chapter",
        });

        if (item?.bounds) {
          this._highlightTaskRegion(item.bounds);
        }
      },
    });

    await this._loadPdfOutline();

    await this._updateNavigatorSubjects();

    // Handle auto-navigation to task
    if (autoNavigateTaskId) {
      let taskSubject = this.navigator.subjects.find((s) => s.key === "task");
      let itemIndex = taskSubject
        ? taskSubject.items.findIndex((i) => i.id === autoNavigateTaskId)
        : -1;

      // Retry loop: wait for text editor to render if task not found yet
      let retries = 0;
      while (itemIndex === -1 && retries < 20) {
        await new Promise((r) => setTimeout(r, 100));
        await this._updateNavigatorSubjects();
        taskSubject = this.navigator.subjects.find((s) => s.key === "task");
        itemIndex = taskSubject
          ? taskSubject.items.findIndex((i) => i.id === autoNavigateTaskId)
          : -1;
        retries++;
      }

      if (taskSubject && itemIndex !== -1) {
        // Select subject and navigate
        this.navigator.currentSubjectIndex = this.navigator.subjects.indexOf(taskSubject);
        this.navigator.currentItemIndex = itemIndex;
        this.navigator._render();
        this.navigator._navigateTo(itemIndex);
      } else {
        console.warn(`[NoteCanvas] Failed to find task ${autoNavigateTaskId} after retries`);
      }
    } else if (this.activeSearchQuery) {
      // Handle auto-navigation to first search result
      const searchSubject = this.navigator.subjects.find((s) => s.key === "search");
      if (searchSubject && searchSubject.items.length > 0) {
        this.navigator.currentSubjectIndex = this.navigator.subjects.indexOf(searchSubject);
        this.navigator.currentItemIndex = 0;
        this.navigator._render();
        this.navigator._navigateTo(0);
      }
    }
  }

  /**
   * Build and set navigator subjects based on current note state.
   * @private
   */
  async _updateNavigatorSubjects() {
    if (!this.navigator) return;

    const subjects = [];

    // 1. Search term matches
    if (this.activeSearchQuery) {
      const searchItems = await this._getSearchMatchPositions(this.activeSearchQuery);
      if (searchItems.length > 0) {
        subjects.push({ key: "search", label: "Search", items: searchItems });
      }
    }

    // 2. PDF pages
    const pageItems = pageNavigatorItems(this.mediaManager?.getItems());
    if (pageItems.length > 0) {
      subjects.push({ key: "pdf-page", label: "Pages", items: pageItems });
    }

    // 3. PDF chapters
    if (this._pdfOutline && this._pdfOutline.length > 0) {
      subjects.push({
        key: "pdf-chapter",
        label: "Chapters",
        items: this._pdfOutline,
      });
    }

    // 4. Highlighter strokes (grouped within 50px)
    const markerStrokes = this.noteData.strokes.filter((s) => s.type === "marker" && !s._deleted);
    if (markerStrokes.length > 0) {
      const rawItems = markerStrokes
        .map((s) => ({ y: Math.min(...s.y) }))
        .sort((a, b) => a.y - b.y);

      // Group items within 50px vertically
      const grouped = [];
      let group = [rawItems[0]];
      for (let i = 1; i < rawItems.length; i++) {
        if (rawItems[i].y - group[group.length - 1].y <= 50) {
          group.push(rawItems[i]);
        } else {
          const avgY = group.reduce((sum, it) => sum + it.y, 0) / group.length;
          grouped.push({ y: avgY });
          group = [rawItems[i]];
        }
      }
      const avgY = group.reduce((sum, it) => sum + it.y, 0) / group.length;
      grouped.push({ y: avgY });

      subjects.push({ key: "highlighter", label: "Highlights", items: grouped });
    }

    // 5. Tasks
    const tasks = (this.noteData.tasks || []).filter((t) => {
      if (t.type === "stroke") {
        return t.strokeIds.some((id) => {
          const stroke = this.noteData.strokes.find((s) => s.id === id);
          return stroke && !stroke._deleted && !stroke.isDeleted;
        });
      }
      return true;
    });
    if (tasks.length > 0) {
      const taskItems = tasks
        .map((t) => {
          // Stroke Task
          if (t.type === "stroke") {
            let minY = Infinity;
            let maxY = -Infinity;
            let minX = Infinity;
            let maxX = -Infinity;
            let hasStrokes = false;

            t.strokeIds.forEach((id) => {
              const stroke = this.noteData.strokes.find((s) => s.id === id);
              if (stroke && !stroke._deleted && !stroke.isDeleted) {
                hasStrokes = true;
                for (let i = 0; i < stroke.y.length; i++) {
                  minY = Math.min(minY, stroke.y[i]);
                  maxY = Math.max(maxY, stroke.y[i]);
                  minX = Math.min(minX, stroke.x[i]);
                  maxX = Math.max(maxX, stroke.x[i]);
                }
              }
            });
            if (!hasStrokes) return null;
            return {
              y: (minY + maxY) / 2,
              label: t.checked ? "done" : "open",
              id: t.id,
              bounds: { x: minX, y: minY, w: maxX - minX, h: maxY - minY },
            };
          }
          // Text tasks: approximate position from DOM if available (any text box)
          const el = this.textEditorLayer?.findTaskElement(t.id);
          if (!el) {
            return null;
          }
          const scrollTop = this.scroller.getScrollTop();
          const scrollLeft = this.scroller.getScrollLeft();
          const rect = el.getBoundingClientRect();

          // Skip if not rendered yet
          if (rect.width === 0 && rect.height === 0) {
            return null;
          }

          const containerRect = this.scroller.getViewportElement().getBoundingClientRect();
          const y = (rect.top - containerRect.top + scrollTop) / this.zoomScale;

          // Calculate bounds for highlight
          const viewportWidth = this.scroller.getViewportSize().width;
          const scaledContentWidth = this.maxContentWidth * this.zoomScale;
          const offsetX =
            scaledContentWidth < viewportWidth ? (viewportWidth - scaledContentWidth) / 2 : 0;
          const x = (rect.left - containerRect.left + scrollLeft - offsetX) / this.zoomScale;
          const w = rect.width / this.zoomScale;
          const h = rect.height / this.zoomScale;

          return { y, label: t.checked ? "done" : "open", id: t.id, bounds: { x, y, w, h } };
        })
        .filter(Boolean)
        .sort((a, b) => a.y - b.y);

      if (taskItems.length > 0) {
        subjects.push({ key: "task", label: "Tasks", items: taskItems });
      }
    }

    // Auto-select: search if active, else pdf-page, else highlighter, else task
    let autoSelect;
    if (this.activeSearchQuery && subjects.some((s) => s.key === "search")) {
      autoSelect = "search";
    } else if (subjects.some((s) => s.key === "pdf-page")) {
      autoSelect = "pdf-page";
    } else if (subjects.some((s) => s.key === "highlighter")) {
      autoSelect = "highlighter";
    } else if (subjects.some((s) => s.key === "task")) {
      autoSelect = "task";
    }

    this.navigator.setSubjects(subjects, autoSelect);

    // Auto-expand if search query is active
    if (this.activeSearchQuery && subjects.length > 0 && !this.navigator.expanded) {
      this.navigator.expanded = true;
      this.navigator._render();
    }
  }

  /**
   * Initialize sound recording dialog.
   * @private
   */
  _initSoundDialog() {
    const scrollerContainer = this.containerElement.querySelector(
      ".note-canvas__scroller-container",
    );
    if (!scrollerContainer) return;

    this.recordingManager = new RecordingManager({
      readOnly: this.readOnly,
      onChange: () => {},
      onSave: ({ recordings, deletedRecordings }) => {
        this._saveRecordingChanges(recordings, deletedRecordings);
      },
    });

    this.recordingManager.setRecordings(this.noteData.recordings ?? []);

    this.soundDialog = new SoundDialog(scrollerContainer, this.recordingManager);
  }

  /**
   * Persist recording changes via the StorageWorker.
   * @private
   */
  _saveRecordingChanges(recordings, deletedRecordings) {
    if (!this.noteId || this.readOnly) return;
    this.noteData.recordings = recordings;
    this.noteData.deletedRecordings = deletedRecordings;
    this.mediaChanged = true;

    if (_IS_NEXTCLOUD) {
      const notebookId = this.noteData.notebookId ?? null;
      // Upload any new recording blobs then save metadata
      const uploads = recordings
        .filter((r) => r.fileId)
        .map((r) => {
          const uploadPromise = getFile(r.fileId)
            .then((blob) => {
              if (blob) return saveMediaForNote(blob, r.fileId, this.noteId, notebookId);
            })
            .catch((e) =>
              console.error("[NoteCanvas] WebDAV recording upload failed:", r.fileId, e),
            );
          // Register so SoundDialog can await upload completion before setting audio src
          registerPendingUpload(r.fileId, uploadPromise);
          return uploadPromise;
        });
      const noteId = this.noteId;
      const versionFields = this._versionFields("recordings");
      Promise.all(uploads).then(async () => {
        await updateNote(noteId, { recordings, deletedRecordings, ...versionFields }).catch((e) =>
          console.error("[NoteCanvas] WebDAV recordings save failed:", e),
        );
        // Remove server binaries for deleted recordings. Include media + pdfSource
        // fileIds (saved via _saveMediaChanges) so we don't delete live media.
        const validFileIds = [
          ...recordings.filter((r) => !r.deleted).map((r) => r.fileId),
          ...(this.noteData.media ?? []).map((i) => i.fileId),
          this.noteData.pdfSource,
          ...(this.historyManager?.referencedFileIds() ?? []), // D12, as in _runMediaSave
        ].filter(Boolean);
        await cleanupNoteMedia(noteId, notebookId, validFileIds).catch((e) =>
          console.error("[NoteCanvas] WebDAV orphan recording cleanup failed:", e),
        );
      });
      return;
    }

    if (!this.strokeManager) return;
    this.strokeManager.saveRecordings({ recordings, deletedRecordings });
  }

  /**
   * Flash a highlight on a specific task region
   * @private
   */
  _highlightTaskRegion(bounds) {
    if (this.renderer) {
      this.renderer.setHighlights([bounds]);
      // Clear highlight after animation
      setTimeout(() => {
        this.renderer.setHighlights([]);
      }, 1500);
    }
  }

  /**
   * Collect Y positions of all search term matches across content types.
   * @private
   * @param {string} query
   * @returns {Promise<Array<{y: number}>>}
   */
  async _getSearchMatchPositions(query) {
    const positions = [];

    const regex = searchRegex(query);

    // 1. Handwriting recognition matches
    const recognition = this._getRecognition();
    if (recognition?.words && Array.isArray(recognition.words)) {
      // One entry per occurrence, so the navigator counts what is on the page.
      // Highlighting collapses neighbouring bands into one span; counting must
      // not, or several visible matches report as one.
      positions.push(...collectMatchPositions(recognition.words, regex));
    }

    // 2. PDF text matches — find precise Y position of each match within pages
    // Blank pages have no text (pdf_pages_design.md §6)
    const pdfPages = this.mediaManager?.getItems().filter((i) => i.type === "pdf-page" && !i.blank);
    if (pdfPages && pdfPages.length > 0) {
      const pageChecks = pdfPages.map(async (pageItem) => {
        try {
          const page = await loadPdfPage(pageItem.fileId, pageItem.pageIndex);
          const cached = this.pdfTextLayerManager?.textContentCache?.get(pageItem.id);
          const content = cached || (await page.getTextContent({ normalizeWhitespace: true }));
          const viewport = page.getViewport({ scale: 1.0 });
          const displayScale = pageItem.width / viewport.width;

          const matches = [];
          for (const textItem of content.items) {
            if (!textItem.str) continue;
            const r = new RegExp(pattern, "gi");
            if (r.test(textItem.str)) {
              // transform[5] is Y in PDF coords (bottom-up), convert to top-down
              const pdfY = viewport.height - textItem.transform[5];
              const contentY = pageItem.y + pdfY * displayScale;
              matches.push({ y: contentY });
            }
          }
          return matches;
        } catch (_e) {
          return [];
        }
      });
      const results = await Promise.all(pageChecks);
      for (const pageMatches of results) {
        for (const m of pageMatches) {
          positions.push(m);
        }
      }
    }

    // 3. Text editor matches — check raw note content with regex
    if (this.noteData?.content) {
      // Strip HTML tags for matching. Used only for a regex.test() search match,
      // never written back into the DOM, so an imprecise tag-strip isn't an XSS risk.
      const textContent = this.noteData.content.replace(/<[^>]+>/g, ""); // codeql[js/incomplete-multi-character-sanitization]
      regex.lastIndex = 0;
      if (regex.test(textContent)) {
        // Content matches — add position at top (text editor starts at y=0)
        positions.push({ y: 0 });
      }
    }

    // Sort by Y and deduplicate nearby positions (within 20px)
    positions.sort((a, b) => a.y - b.y);
    const deduped = [];
    for (const pos of positions) {
      if (deduped.length === 0 || pos.y - deduped[deduped.length - 1].y > 20) {
        deduped.push(pos);
      }
    }

    return deduped;
  }

  /**
   * Set up global event listeners
   * @private
   */
  _setupEventListeners() {
    // Theme changes
    window.addEventListener("datachange", this._onDataChange);
    window.addEventListener(SHARE_ENDED_EVENT, this._onShareEnded);
    window.addEventListener(SHARE_ACCESS_REDUCED_EVENT, this._onAccessReduced);
    window.addEventListener("themechange", this._onThemeChange);
    window.addEventListener("recognition-job-complete", this._onRecognitionJobComplete);

    // Zoom via mouse wheel
    const viewport = this.scroller.getViewportElement();
    viewport.addEventListener("wheel", this._onWheel, { passive: false });

    // Navigation (Pan/Zoom) via Pointer Events
    viewport.addEventListener("pointerdown", this._onPointerDownNav);
    viewport.addEventListener("pointermove", this._onPointerMoveNav);
    viewport.addEventListener("pointerup", this._onPointerUpNav);
    viewport.addEventListener("pointercancel", this._onPointerUpNav);
    viewport.addEventListener("pointerleave", this._onPointerUpNav);
    viewport.addEventListener("touchmove", this._onTouchMoveNav, { passive: true });
    viewport.addEventListener("touchend", this._onTouchEndNav, { passive: true });
    viewport.addEventListener("touchcancel", this._onTouchEndNav, { passive: true });

    // Mouse hover affordance for images (shows the option button on hover)
    viewport.addEventListener("pointermove", this._onPointerMoveHover);
    viewport.addEventListener("pointerleave", this._onPointerLeaveHover);

    // Backstop for missed pointerup/pointercancel (observed on iOS Safari:
    // a dropped end event leaves a stale entry in activePointers, which
    // permanently miscounts fingers and silently breaks pan/pinch until the
    // note is reopened). Capture phase on window so it fires even if the
    // original target was removed or something stopped propagation.
    window.addEventListener("pointerup", this._onWindowPointerEnd, true);
    window.addEventListener("pointercancel", this._onWindowPointerEnd, true);
    document.addEventListener("visibilitychange", this._onVisibilityChange);

    // Input of any kind holds off the live check (liveRefresh.js). Capture and
    // passive: they only note the time, and nothing can stop them
    viewport.addEventListener("pointerdown", this._onUserInput, { capture: true, passive: true });
    viewport.addEventListener("pointerup", this._onUserInput, { capture: true, passive: true });
    // A pen hovering over the page is about to write: nothing may start now
    viewport.addEventListener("pointermove", this._onPenHover, { capture: true, passive: true });
    window.addEventListener("keydown", this._onUserInput, { capture: true, passive: true });
    window.addEventListener("input", this._onUserInput, { capture: true, passive: true });
    window.addEventListener("online", this._onConnectivityChange);
    window.addEventListener("offline", this._onConnectivityChange);
    window.addEventListener(SHARING_PREF_EVENT, this._onSharingPreference);

    // Right-click paste menu (stopPropagation prevents the global window prevention in main.js)
    viewport.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (AppClipboard.canPasteInMode(this.mode)) {
        this._showPasteMenu(e.clientX, e.clientY);
      }
    });

    window.addEventListener("keydown", this._onKeyDown);
  }

  /**
   * Handle external data changes (e.g., from sync)
   * @private
   */
  async _onDataChange(e) {
    await this.handleExternalDataChange(e);
  }

  /**
   * Adopt a recognition result that landed while this note was open.
   *
   * A queued job finishes long after the run was requested, and the note may
   * well have been closed and reopened since. When it *is* open, the ordinary
   * `datachange` path will not help: recognition writes are source:"local", and
   * handleExternalDataChange ignores those so our own saves do not wipe the undo
   * history on every stroke. So the queue tells us directly, and we take only
   * what changed — no reload, no undo loss.
   *
   * @param {CustomEvent} e
   * @private
   */
  _onRecognitionJobComplete(e) {
    const { noteId, recognition } = e?.detail || {};
    if (!noteId || noteId !== this.noteId || !recognition) return;
    if (!this.noteData) return;

    this.noteData.recognition = recognition;
    // Re-apply any active search so new matches highlight immediately rather
    // than only after the note is reopened.
    if (this.activeSearchQuery) this._highlightSearchTerms(this.activeSearchQuery);
  }

  /**
   * Decide whether a `datachange` event should reload the open note, and do it.
   *
   * Sole owner of that decision. Previously the guards were split across this
   * method and a second listener in index.js, which meant each guard only
   * applied to whichever listener the event happened to route through: events
   * without a `detail` (sync, overview, recycle bin) bypassed the mid-drawing
   * deferral here, while an event carrying a matching noteId ran
   * applyLiveUpdate() twice, concurrently, from both listeners.
   *
   * @param {CustomEvent} e - The `datachange` event
   * @returns {Promise<boolean>} true if the note was reloaded
   */
  async handleExternalDataChange(e) {
    if (!this.noteId) return false;

    // Listeners are registered part-way through load(), before isInitialized
    // flips. In that window index.js owns the event (it rebuilds the instance),
    // so bail out rather than have both act on it.
    if (!this.isInitialized) return false;

    const { noteId, source } = e?.detail || {};

    // A detail-less event means "something changed somewhere" (sync, overview,
    // recycle bin). It is not addressed to a note, so it still applies to ours —
    // _takeInNote decides whether anything really moved.
    if (noteId && noteId !== this.noteId) return false;

    // Local saves (our own writes) must not reload: applyLiveUpdate() rebuilds
    // noteData from storage and clears the undo history, so reacting to them
    // wipes undo after every stroke.
    if (source === "local") return false;

    // The user is writing: nothing is read, merged or redrawn until they pause
    // (the live check picks it up then, see _liveCheck)
    if (this._deferWhileWriting()) {
      console.log("[NoteCanvas] Data change detected while writing. Deferring update.");
      return false;
    }
    return this._takeInExternalChange();
  }

  /**
   * Take in what someone else stored: the text first, then strokes and the rest.
   * @returns {Promise<boolean>} true if the strokes were updated
   * @private
   */
  async _takeInExternalChange() {
    const reconciledNoteId = this.noteId;
    await this.liveText?.reconcile();
    if (this.noteId !== reconciledNoteId) return false;

    // The user started drawing meanwhile. Defer until they pause, or the reload
    // would yank noteData out from under the in-progress stroke.
    if (this._deferWhileWriting()) return false;

    // What changed is decided stroke by stroke (_takeInNote): metadata-only churn
    // (a sync stamping etags) redraws nothing. A stroke-count check used to stand
    // here and missed every change that keeps the count: a moved or recoloured
    // stroke, one erased and one drawn.
    return this.applyLiveUpdate();
  }

  /**
   * Whether the user is writing now (a stroke under way, or input within the
   * live check's quiet period). If so, what storage holds is taken in at their
   * next pause instead.
   * @private
   */
  _deferWhileWriting() {
    const writing = this.liveRefresh ? !this.liveRefresh.isIdle() : this.inputHandler?.isDrawing;
    if (!writing) return false;
    this.pendingLiveUpdate = true;
    this.liveRefresh?.soon();
    return true;
  }

  /**
   * Start looking now and then for someone else's changes to this note
   * (liveRefresh.js decides when; _liveCheck what).
   * @private
   */
  _startLiveRefresh() {
    this.liveRefresh = new LiveRefresh({
      check: () => this._liveCheck(),
      // Looking for others' changes belongs to notebook sharing (a preview, off by
      // default): off, the open note is refreshed only by the periodic sync
      isEnabled: () => isSharingEnabled(),
      isBusy: () =>
        Boolean(this.inputHandler?.isDrawing) ||
        this.activePointers.size > 0 ||
        Boolean(this.insertSpaceState || this.transformState || this.mediaDragState),
    });
    this.liveRefresh.start();
  }

  /**
   * One look for someone else's changes, run only while the user pauses.
   * Native: when the notebook changed on the server, a silent sync, whose
   * `datachange` brings the changes in (handleExternalDataChange). Nextcloud
   * app: the note file's etag, and the note itself only when it changed.
   * @returns {Promise<string|undefined>} "deferred" to look again at the next pause
   * @private
   */
  async _liveCheck() {
    if (!this.isInitialized || !this.noteId) return undefined;
    // A change announced while the user was writing comes first
    if (this.pendingLiveUpdate) {
      this.pendingLiveUpdate = false;
      await this._takeInExternalChange();
      return undefined;
    }
    if (!isSharingEnabled()) return undefined;
    if (_IS_NEXTCLOUD) return this._liveCheckNextcloud();
    // The open note synced by itself, its work in the storage worker (review P4, 4.3)
    if (this.strokeManager?.worker) {
      const outcome = await this._liveSyncOpenNote();
      if (outcome !== "full") return outcome;
      // What that does not handle takes the notebook's full sync, as before, but
      // not at every look: a look comes every few seconds, a full sync is heavy
      if (Date.now() - this._lastFullLiveSync < FULL_LIVE_SYNC_INTERVAL_MS) return "unchanged";
      this._lastFullLiveSync = Date.now();
    }
    const { syncIfNotebookChanged } = await import("../../modules/autoSync.js");
    return syncIfNotebookChanged(this.noteData?.notebookId ?? null, {
      isIdle: () => this.liveRefresh?.isIdle() ?? true,
      // What the user wrote here goes up at their pause, not only when the note closes
      noteId: this.readOnly ? null : this.noteId,
    });
  }

  /**
   * Native: sync the open note alone (liveNoteSync.js) and take in what it
   * brought. The delta is applied at once if the user still pauses; otherwise it
   * is taken in at the next pause (from storage, where the sync put it).
   * @returns {Promise<string>} the sync's outcome; "full" when the full sync must run
   * @private
   */
  async _liveSyncOpenNote({ force = false } = {}) {
    const noteId = this.noteId;
    const { liveSyncOpenNote } = await import("../../modules/liveNoteSync.js");
    const { outcome, delta } = await liveSyncOpenNote({
      noteId,
      notebookId: this.noteData?.notebookId ?? null,
      ask: (message) => this._askWorker({ ...message, key: this._encryptionKey() }),
      view: () => this._editorView(),
      // A page operation waits for nothing: the user asked for it now
      isIdle: () => force || (this.liveRefresh?.isIdle() ?? true),
      force,
    });
    if (
      delta &&
      this.noteId === noteId &&
      this.isInitialized &&
      (force || !this._deferWhileWriting())
    ) {
      perfSync("take-in apply", () => this._applyTakeIn(delta));
      // The text came with it into storage: LiveText merges it (off the main
      // thread). A page operation waits for it: its boxes decide what moves
      if (this.liveText && delta.stored.content !== this.liveText.expected) {
        const reconciled = this.liveText.reconcile();
        if (force) await reconciled;
      }
    }
    return outcome;
  }

  /**
   * The Nextcloud app's look: the server holds the note, so a changed etag means
   * someone else saved it. The note is then read once, and its strokes and text
   * are taken in, and the storage layer told so, in one synchronous step: no save
   * can come between that would merge again with what the editor already shows,
   * or overwrite it with an editor that does not show it yet.
   * @private
   */
  async _liveCheckNextcloud({ force = false } = {}) {
    const noteId = this.noteId;
    // A page operation must know (D13): a look that cannot tell throws (strict)
    const seen = await remoteNoteChange(noteId, { strict: force });
    if (!seen || this.noteId !== noteId) return undefined;
    const later = (reason) => {
      console.debug(`[NoteCanvas] Live check: change found, taken in later (${reason})`);
      return "deferred";
    };
    // A page operation takes the change in now: the user asked for it (D13)
    const idle = () => force || this.liveRefresh?.isIdle();
    if (!idle()) return later("the user is writing");
    if (this.liveText && !this.liveText.canTakeIn) return later("the text is being reconciled");

    // Read, parsed and merged in the note-file worker, strokes and text alike;
    // only the delta comes back (review P4, 4.7)
    const text = this.liveText?.snapshot() ?? null;
    const read = await perfAsync("live take-in (worker)", () =>
      takeInStoredNote(noteId, this._editorView(), text),
    );
    if (this.noteId !== noteId || !this.isInitialized) return undefined;
    // The changed note could not be read: not taken in
    if (!read) return force ? "failed" : undefined;
    // A save of ours came between: it merged with what it found and announced
    // that ("merge" datachange), so the editor takes it in that way
    if (!noteSyncUnchanged(noteId, seen)) {
      console.debug("[NoteCanvas] Live check: a save of ours merged the change meanwhile");
      // A page operation looks once more once that is taken in
      return force ? "deferred" : undefined;
    }
    if (!idle()) return later("the user is writing");
    if (this.liveText && !this.liveText.canTakeIn) return later("the text is being reconciled");
    // Typed since the text was sent: the merge no longer fits it
    if (text && this.liveText.snapshot().editorText !== text.editorText) {
      return later("the text changed meanwhile");
    }

    perfSync("take-in apply", () => {
      this._applyTakeIn(read.delta);
      if (read.text) {
        this.liveText.applyMerged({
          remote: read.text.remote,
          merged: read.text.merged,
          editorText: text.editorText,
        });
      }
    });
    adoptRemoteNote(noteId, {
      etag: read.etag,
      base: this.liveText ? this.liveText.baseline : read.delta.stored.content,
    });
    return "taken";
  }

  /** Pen, touch, mouse or key input: the live check waits for the user to pause. */
  _onUserInput(event) {
    // Typing into a field outside the note (a dialog, the search box) is not writing
    if (event?.type === "keydown" || event?.type === "input") {
      const target = event.target;
      if (
        target instanceof Element &&
        !this.containerElement?.contains(target) &&
        target.closest("input, textarea, select, [contenteditable]")
      ) {
        return;
      }
    }
    this.liveRefresh?.noteInput();
    if (event?.type === "pointerdown") notePenDown();
    else if (event?.type === "pointerup") notePenUp();
  }

  /**
   * A pen in the air over the canvas (no button, no contact): writing is about
   * to resume, so it counts as input. It arrives before the pen touches down,
   * which keeps every look and take-in away from that moment (review P4, 4.4).
   * Touch has no hover. One assignment per event.
   */
  _onPenHover(event) {
    if (event.pointerType === "pen" && event.buttons === 0) this.liveRefresh?.noteInput();
  }

  /** Online again (or offline): the live check resumes (or stops). */
  _onConnectivityChange() {
    this.liveRefresh?.wake();
  }

  /**
   * Handle scroll events from VirtualScroller
   * Uses requestAnimationFrame batching to coalesce multiple scroll events per frame
   * @private
   */
  _onScroll(scrollTop, scrollLeft, viewportHeight) {
    // Always record the latest position, even mid-pinch. The scroll events a
    // pinch generates (VirtualScroller.setZoom writes scrollTop/scrollLeft to
    // keep the fixed point anchored) used to be discarded outright, so the
    // renderer's idea of the scroll position went stale for the whole gesture
    // and the end-of-gesture render snapped the view back to the last position
    // it knew about.
    this._pendingScroll = { scrollTop, scrollLeft, viewportHeight };

    // During a pinch, only the bookkeeping above runs: setZoom already drives
    // the visual transform each move, so scheduling a second render here would
    // duplicate that work at gesture rate on exactly the devices least able to
    // afford it.
    if (this._isZooming) return;

    // Schedule render on next animation frame (coalesces multiple scroll events)
    if (!this._scrollRafId) {
      this._scrollRafId = requestAnimationFrame(() => {
        this._scrollRafId = null;

        if (!this._pendingScroll) return;
        const { scrollTop, scrollLeft, viewportHeight } = this._pendingScroll;
        this._pendingScroll = null;

        // Infinite scroll expansion
        const contentScrollTop = scrollTop / this.zoomScale;
        const contentViewportHeight = viewportHeight / this.zoomScale;

        if (this.contentHeight > 0) {
          const distanceToBottom = this.contentHeight - (contentScrollTop + contentViewportHeight);
          if (distanceToBottom < 500) {
            this._expandCanvas(1000);
          }
        }

        if (!this.renderer) return;

        // If we have a pending media update (from sync), force a redraw of the media layer
        if (this._pendingMediaUpdate) {
          this.renderer.forceRedraw();
          this._pendingMediaUpdate = false;
        }

        this.renderer.render(
          scrollTop,
          viewportHeight,
          scrollLeft,
          this.strokeManager?.currentStroke,
        );
        // Read scroll/zoom geometry once and share it across every overlay
        // update, rather than each re-querying the scroller for the same values.
        const frame = this._getFrameContext();
        this._updateMediaOverlay(frame);
        this._updateSelectionOverlay(frame);
        this._updateTaskCheckboxes(frame);
        this._updatePdfTextLayers(frame);
        this._updateTextEditorLayer(frame);
        this._updatePdfControlsPosition(frame);
      });
    }
  }

  /**
   * Update PDF text layer positions
   * @private
   */
  _updatePdfTextLayers(frame = null) {
    if (!this.pdfTextLayerManager) return;

    const { scrollLeft, scrollTop, viewportHeight, offsetX } = frame || this._getFrameContext();
    const viewportBounds = this.scroller.getViewportBounds();

    this.pdfTextLayerManager.update(
      viewportBounds,
      this.zoomScale,
      scrollLeft,
      scrollTop,
      offsetX,
      viewportHeight,
    );
  }

  /**
   * Update text editor layer position based on current scroll and zoom
   * @private
   */
  _updateTextEditorLayer(frame = null) {
    if (!this.textEditorLayer) return;

    const { scrollLeft, scrollTop, offsetX } = frame || this._getFrameContext();
    this.textEditorLayer.update(this.zoomScale, scrollLeft, scrollTop, offsetX);
  }

  /**
   * Handle text content change from the editor
   * @private
   * @param {string} html - HTML content
   * @param {Object} [options]
   * @param {boolean} [options.skipTaskCleanup] - Skip orphaned-task cleanup.
   *   Used by undo/redo: a text undo temporarily removes task spans from the
   *   DOM while their records must survive so redo can restore a consistent
   *   state (the paired MarkTaskCommand manages the records).
   */
  _onTextContentChange(html, { skipTaskCleanup = false } = {}) {
    if (this.readOnly) return;
    // A box moved here (by the user or a page operation) gets a fresh shift
    // record before it is saved (pdf_pages_design.md D11)
    if (this.versions) {
      const stamped = this.versions.stampBoxes(html, this.noteData);
      if (stamped.records.size > 0) {
        this.textEditorLayer?.setBoxRecords(stamped.records);
        html = stamped.html;
      }
    }
    this.noteData.content = html;
    this.textChanged = true;

    if (this.liveText) this.liveText.save(html);
    else this._writeText(html);

    // Clean up orphaned text tasks (spans removed by editing)
    if (!skipTaskCleanup && this.textEditorLayer?.cleanupOrphanedTextTasks(this.noteData.tasks)) {
      this._saveTasks();
      this._updateNavigatorSubjects();
    }
  }

  /**
   * Store the note's text.
   * @param {string} html
   * @param {string} [expected] - the stored text this replaces; the native worker
   *   refuses the write when storage holds something else by now
   * @returns {Promise<"saved"|"stale"|"failed">}
   * @private
   */
  _writeText(html, expected) {
    if (_IS_NEXTCLOUD) {
      // In NC build the worker is disabled — save content directly to WebDAV.
      // Text is debounced by TextLayer before calling here, so no extra debounce needed.
      // The write merges with what the server holds (storage.webdav.js), and a merge
      // is announced as a "merge" datachange, which reconciles the editor.
      const saved = updateNote(this.noteId, { content: html }).then(
        () => "saved",
        (e) => {
          console.error("[NoteCanvas] WebDAV text save failed:", e);
          return "failed";
        },
      );
      this._pendingTextSave = saved;
      return saved;
    }
    const worker = this.strokeManager?.worker;
    if (!worker) return Promise.resolve("failed");
    // Save via worker (reuse StrokeManager's worker for sequential message processing)
    return this._askWorker({
      type: "SAVE_CONTENT",
      noteId: this.noteId,
      content: html,
      expected,
      key: this._encryptionKey(),
    });
  }

  /**
   * Post a request to the storage worker and wait for its answer (null when the
   * note closes first).
   * @private
   */
  _askWorker(message) {
    const requestId = ++this._nextContentRequest;
    return new Promise((resolve) => {
      this._contentRequests.set(requestId, resolve);
      this.strokeManager.worker.postMessage({ ...message, requestId });
    });
  }

  /**
   * The note's stored text, read after every write issued so far.
   * @returns {Promise<{content: string, author?: string}|null>} null when unreadable
   * @private
   */
  async _readStoredText() {
    if (_IS_NEXTCLOUD) {
      // Our own pending writes first (readStoredNoteText flushes them), so the read
      // cannot mistake them for someone else's; parsed in the note-file worker
      return readStoredNoteText(this.noteId);
    }
    if (!this.strokeManager?.worker) return null;
    // The worker answers in queue order, i.e. after every save posted before this
    const answer = await this._askWorker({
      type: "READ_CONTENT",
      noteId: this.noteId,
      key: this._encryptionKey(),
    });
    return typeof answer?.content === "string"
      ? { content: answer.content, author: answer.author ?? undefined }
      : null;
  }

  /**
   * LiveText's three-way merge, off the main thread: the storage worker (native)
   * or the note-file worker (Nextcloud app).
   * @returns {Promise<string|null>}
   * @private
   */
  async _mergeTextOffThread(texts) {
    if (_IS_NEXTCLOUD) {
      const { runNoteFileOp } = await import("../../modules/workers/noteFileClient.js");
      return runNoteFileOp("mergeText", texts);
    }
    if (!this.strokeManager?.worker) return null;
    const answer = await this._askWorker({ type: "MERGE_TEXT", noteId: this.noteId, ...texts });
    return answer?.merged ?? null;
  }

  /** @private */
  _onWorkerMessage(event) {
    const message = event?.data;
    if (!WORKER_ANSWERS.has(message?.type)) return;
    const resolve = this._contentRequests.get(message.requestId);
    if (!resolve) return;
    this._contentRequests.delete(message.requestId);
    resolve(message.type === "CONTENT_SAVED" ? message.outcome : message);
  }

  /**
   * Show text that came from storage (merged with the user's own edits).
   * @param {string} html
   * @private
   */
  _adoptText(html) {
    this.noteData.content = html;
    this.textEditorLayer.replaceContent(html);
    // From storage: not the user's doing; boxes then follow the note's shifts
    this.versions?.rememberBoxes(html);
    queueMicrotask(() => this._placeBoxesByShifts());
    this.textEditorLayer.renderTaskCheckboxes(this.noteData.tasks);
    // Undo steps were recorded against the old text; replaying one would undo the other version
    this.historyManager?.clear();
    if (this.activeSearchQuery) this._highlightSearchTerms(this.activeSearchQuery);
  }

  /**
   * Show every text box that follows recorded shifts where the shifts the note
   * knows put it (pdf_pages_design.md D11, boxShifts.js), and save that: a box
   * made elsewhere during a page operation here, or one this editor holds
   * while another device's page operation arrives. Not an edit of the user's.
   * @private
   */
  _placeBoxesByShifts() {
    const layer = this.textEditorLayer;
    // Also run from a microtask: the editor may be gone by then
    if (typeof layer?.getContent !== "function" || !this.noteData) return;
    const html = layer.getContent();
    const placed = normalizeContentBoxes(html, this.noteData.shifts);
    if (placed === html) return;
    layer.replaceContent(placed);
    this.versions?.rememberBoxes(placed);
    if (this.readOnly) this.noteData.content = placed;
    else this._onTextContentChange(placed, { skipTaskCleanup: true });
  }

  /** The local encryption key, when the app is unlocked. @private */
  _encryptionKey() {
    if (!isAppUnlocked()) return null;
    try {
      return getEncryptionKey();
    } catch (_e) {
      return null; // Key not available
    }
  }

  /**
   * Handle text content height change (for expanding scrollable area)
   * @private
   * @param {number} textHeight - New text content height in content pixels
   */
  _onTextHeightChange(textHeight) {
    const neededHeight = textHeight + 200;
    if (neededHeight > this.contentHeight) {
      this._expandCanvas(neededHeight - this.contentHeight);
    }
  }

  /**
   * Create the floating "exit fullscreen" button and keep it in sync with the
   * actual fullscreen state. Shown only while fullscreen is active — the
   * options menu is the way in, this is the always-visible way out.
   *
   * No-op outside the Nextcloud build, where no button is created at all.
   * @private
   */
  _setupFullscreenExitButton(scrollerContainer) {
    if (!isFullscreenAvailable()) return;

    const btn = document.createElement("button");
    btn.className = "note-canvas__fullscreen-exit";
    btn.type = "button";
    btn.title = t("toolbar.exitFullscreen");
    btn.setAttribute("aria-label", t("toolbar.exitFullscreen"));
    btn.innerHTML = getIcon("minimize", 20);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleFullscreen(false);
    });
    scrollerContainer.appendChild(btn);
    this._fullscreenExitBtn = btn;

    // Drives visibility from the module's state rather than from the click, so
    // an Esc-initiated exit hides the button too.
    this._unsubscribeFullscreen = onFullscreenChange((active) => {
      btn.classList.toggle("note-canvas__fullscreen-exit--visible", active);
    });
  }

  /**
   * Handle viewport resize events
   * @private
   */
  _onViewportResize(width, height) {
    if (!this.renderer || !this.spatialIndex || height <= 0) return;

    // Only rebuild spatial index if height change is very significant (>2x or <0.5x)
    // This avoids expensive O(n) rebuilds on routine resize events
    const currentBucketHeight = this.spatialIndex.bucketHeight;
    const ratio = height / currentBucketHeight;
    if (ratio < 0.5 || ratio > 2.0) {
      this.spatialIndex.setBucketHeight(height, this.noteData?.strokes || []);
    }

    // Resize renderer. The buffer is sized in screen pixels, so pass the screen
    // viewport straight through — dividing by zoom here would make the buffer
    // grow without bound on zoom-out.
    this.renderer.resize(width, height);

    // If we have a pending media update, force redraw now
    if (this._pendingMediaUpdate) {
      this.renderer.forceRedraw();
      this._pendingMediaUpdate = false;
    }

    // Re-render
    const scrollTop = this.scroller.getScrollTop();
    const scrollLeft = this.scroller.getScrollLeft();
    this.renderer.render(scrollTop, height, scrollLeft, this.strokeManager?.currentStroke);
    this._updateMediaOverlay();
    this._updatePdfTextLayers();
    this._updateTextEditorLayer();
    this._updatePdfControlsPosition();
    this._updateTaskCheckboxes();
  }

  /**
   * Handle theme changes
   * @private
   */
  _onThemeChange() {
    if (!this.renderer) return;
    this.renderer.invalidatePdfRenderables();
    this.renderer.forceRedraw();
  }

  /**
   * Expand canvas height for infinite scrolling
   * @private
   */
  _expandCanvas(amount) {
    this.contentHeight += amount;
    this.scroller.setContentSize(this.maxContentWidth, this.contentHeight);
    this.renderer.setContentSize(this.maxContentWidth, this.contentHeight);
    if (this.textEditorLayer) {
      this.textEditorLayer.setContentHeight(this.contentHeight);
    }

    // Force reflow to ensure the browser acknowledges the new scroll height
    this.scroller.container.offsetHeight;
  }

  /**
   * Set the current tool mode
   * @param {string} newMode - 'pan' | 'draw' | 'eraser'
   */
  _setMode(newMode) {
    // A viewer can only look around
    if (this.readOnly) newMode = "pan";
    this.mode = newMode;
    this.autoSwitchedToDrawMode = false;
    this.lassoPoints = [];
    this.transformState = null;
    this.mediaDragState = null;
    this.insertSpaceState = null;
    this._clearLongPress();

    if (this.toolbar) {
      this.toolbar.updateMode(newMode);
    }

    // Clear selection when switching modes (except to pan or lasso)
    if (this.renderer && newMode !== "pan" && newMode !== "lasso") {
      this.renderer.setSelectedStrokes(new Set(), null);
      this.selectedTaskId = null;
      this.taskSelectionBounds = null;
      this.selectionOverlay?.hide();
    }

    if (this.renderer) {
      this.renderer.clearOverlay();
    }

    // Update PDF text layer interactivity (only enabled in pan mode)
    if (this.pdfTextLayerManager) {
      this.pdfTextLayerManager.setMode(newMode);
    }

    // Update text editor layer interactivity (only enabled in text mode)
    if (this.textEditorLayer) {
      this.textEditorLayer.setMode(newMode);
    }

    // Add mode class to container for CSS-based behavior
    this.containerElement.classList.remove(
      "note-canvas--pan-mode",
      "note-canvas--draw-mode",
      "note-canvas--eraser-mode",
      "note-canvas--lasso-mode",
      "note-canvas--insert-space-mode",
      "note-canvas--text-mode",
    );
    this.containerElement.classList.add(`note-canvas--${newMode}-mode`);
  }

  /**
   * Handle stroke start
   * @private
   */
  _onStrokeStart(props) {
    if (this.mode === "text") return false;

    // Check for task interaction (bounding box)
    if (props.target) {
      const taskBox = props.target.closest(".note-canvas__task-bounding-box");
      if (taskBox) {
        const taskId = taskBox.dataset.taskId;
        const isSelected = this.selectedTaskId === taskId;
        // If not selected, or if selected but NOT in lasso mode (so no transform possible),
        // return false to allow click event (selection/menu toggle).
        if (!isSelected || this.mode !== "lasso") {
          return false;
        }
      }
    }

    if (this.mode === "insert-space") {
      this.insertSpaceState = { startY: props.y, currentY: props.y };
      this.renderer.drawInsertSpaceIndicator(this.insertSpaceState);
      return true;
    }

    // Detect stylus usage
    if (props.pointerType === "pen") {
      this.stylusDetected = true;
      // Auto-switch to draw mode if currently in pan or text mode
      if (this.mode === "pan" || this.mode === "text") {
        this._setMode("draw");
        this.autoSwitchedToDrawMode = true;
      }
    }

    // Handle Media Interactions (Selection & Manipulation)
    const mediaResult = this._handleMediaInteraction(
      props.x,
      props.y,
      props.clientX,
      props.clientY,
    );
    if (mediaResult.consumed) {
      return true; // Started dragging selected media
    }

    if (this.mode === "pan") return false;
    // If stylus has been detected, touch inputs are strictly for navigation (pan/zoom)
    if (this.stylusDetected && props.pointerType === "touch") return false;

    if (this.mode === "eraser") {
      this._handleEraser(props.x, props.y, props.clientX, props.clientY);
      return true;
    }

    if (this.mode === "lasso") {
      // Check for interaction with existing selection
      if (this.renderer?.selectionBounds) {
        const { x, y } = props;
        const handle = this._getHandleAtPoint(x, y);

        if (handle) {
          this._startTransform(handle === "rotate" ? "rotate" : "resize", x, y, handle);
          return true;
        }

        if (this._isPointInSelection(x, y)) {
          this._startTransform("move", x, y);
          return true;
        }
      }

      // If clicking outside selection, clear it
      if (this.renderer?.selectionBounds) {
        const { minX, minY, maxX, maxY } = this.renderer.selectionBounds;
        const { x, y } = props;
        if (x < minX || x > maxX || y < minY || y > maxY) {
          this.renderer.setSelectedStrokes(new Set(), null);
          this.selectedTaskId = null;
          this.taskSelectionBounds = null;
          this.selectionOverlay?.hide();
        }
      }

      this.lassoPoints = [];
      // Store screen coordinates for drawing trail
      this.lassoPoints.push({ x: props.clientX, y: props.clientY });
      return true;
    }

    // The viewport extends past the page wherever the note is narrower than
    // the window (the gutters), and the renderer clips everything to the page,
    // so a stroke started there would be saved but never visible.
    if (props.x < 0 || props.x > this.maxContentWidth) return false;

    const stroke = this.strokeManager.startStroke({
      ...props,
      colorIndex: this.currentPenColorIndex,
      width: this.currentPenWidth,
      type: this.currentPenType,
    });

    this.renderer.drawDirectStroke(stroke);
    return true;
  }

  /**
   * Handle stroke move
   * @private
   */
  _onStrokeMove(points) {
    if (this.insertSpaceState) {
      const lastPoint = points[points.length - 1];
      // Allow dragging up and down
      this.insertSpaceState.currentY = lastPoint.y;
      this.renderer.drawInsertSpaceIndicator(this.insertSpaceState);
      return;
    }

    // Check long press movement threshold
    if (this.longPressTimer) {
      const lastPoint = points[points.length - 1];
      this._checkLongPressMove(lastPoint.clientX, lastPoint.clientY);
    }

    if (this.mediaDragState) {
      const lastPoint = points[points.length - 1];
      this._handleMediaTransformMove(lastPoint.x, lastPoint.y);
      this.renderer.forceRedraw();
      this._updateMediaOverlay();
      return;
    }

    if (this.transformState) {
      const lastPoint = points[points.length - 1];
      this._handleTransformMove(lastPoint.x, lastPoint.y);
      this._updateSelectionOverlay();
      this._updateTaskCheckboxes();
      return;
    }

    if (this.mode === "eraser") {
      const lastPoint = points[points.length - 1];
      // Use the last point for cursor update and erasing
      this._handleEraser(lastPoint.x, lastPoint.y, lastPoint.clientX, lastPoint.clientY);
      return;
    }

    if (this.mode === "lasso") {
      // Add points for trail drawing (screen coords)
      // We use the last point from the batch
      const lastPoint = points[points.length - 1];
      this.lassoPoints.push({ x: lastPoint.clientX, y: lastPoint.clientY });

      // Draw trail on overlay (requires screen coordinates relative to viewport)
      const rect = this.scroller.getViewportElement().getBoundingClientRect();
      const relativePoints = this.lassoPoints.map((p) => ({
        x: p.x - rect.left,
        y: p.y - rect.top,
      }));
      this.renderer.drawLassoTrail(relativePoints);
      return;
    }

    const stroke = this.strokeManager.addPoints(points);
    if (stroke) {
      this.renderer.drawDirectStroke(stroke);
    }
  }

  /**
   * Handle stroke end
   * @private
   */
  _onStrokeEnd() {
    if (this.insertSpaceState) {
      const { startY, currentY } = this.insertSpaceState;
      const yShift = currentY - startY;

      if (yShift !== 0) {
        const affectedStrokeIds = [];
        const affectedMediaIds = [];

        // Find strokes to shift
        this.noteData.strokes.forEach((stroke, index) => {
          if (stroke._deleted || !stroke.id) return;
          const bounds = this.spatialIndex.strokeBounds.get(index);
          if (bounds && bounds.minY > startY) {
            affectedStrokeIds.push(stroke.id);
          }
        });

        // Find media to shift (excluding PDF pages)
        this.noteData.media.forEach((media) => {
          if (media.type !== "pdf-page" && media.y > startY) {
            affectedMediaIds.push(media.id);
          }
        });

        // Also with nothing of this editor's below the line: the shift is
        // recorded, so what someone else drew there moves too (DESIGN §10.7 D)
        // Create and push command BEFORE changing data
        // startY lets the command move recognition bands with the ink they
        // describe; without it they would point at whatever moved into place.
        // Text boxes below the line move too (text boxes DESIGN §7); typing
        // still waiting to become an undo step goes first, so undo order holds
        this.textEditorLayer?.flushHistory?.();
        const affectedBoxIds = this.textEditorLayer?.boxIdsBelow?.(startY) ?? [];
        const command = new ShiftContentCommand(
          yShift,
          affectedStrokeIds,
          affectedMediaIds,
          startY,
          affectedBoxIds,
        );
        this.historyManager?.push(command);

        // Apply the shift
        command.redo(this);
      }

      this.insertSpaceState = null;
      this.renderer.clearOverlay();
      this._setMode("pan"); // Revert to pan mode after action
      return;
    }

    this._clearLongPress();

    if (this.mediaDragState) {
      this.mediaDragState = null;
      this._saveMediaChanges();
      return;
    }

    if (this.transformState) {
      this._endTransform();
      return;
    }

    if (this.mode === "eraser" || this.mode === "lasso") {
      if (this.mode === "eraser") {
        // Commit eraser batch to history (multiple strokes = one undo)
        if (this.eraserMode === "stroke") {
          this._commitEraserBatch();
        } else {
          this._commitPartEraserBatch();
        }
        this._saveErasure();
      } else if (this.mode === "lasso") {
        this._handleLassoEnd();
      }

      // Clear overlay (eraser cursor or lasso trail)
      this.renderer.clearOverlay();
      return;
    }

    // Check for scratch-out gesture (only in draw mode)
    if (this.mode === "draw" && this.strokeManager.currentStroke) {
      const stroke = this.strokeManager.currentStroke;
      if (this.scratchOutEnabled && this._isScratchGesture(stroke)) {
        this._handleScratchErase(stroke);
        this.strokeManager.cancelCurrentStroke();
        this.renderer.forceRedraw(); // Clear the gesture stroke from screen
        return;
      }
    }

    const stroke = this.strokeManager.endStroke();
    if (stroke) {
      // Draw the final segment (tail) of the stroke
      this.renderer.drawDirectStroke(stroke, true);

      // Update spatial index so the stroke is included in future buffer redraws (scroll/zoom)
      const newIndex = this.noteData.strokes.length - 1;
      this.spatialIndex.insert(stroke, newIndex);
      this.strokesChanged = true;

      // Record undo command for drawing
      this.historyManager?.push(new DrawStrokeCommand(stroke, newIndex));

      // The Nextcloud app writes strokes only when asked (StrokeManager._save).
      // Ask at the user's next pause: collaborators see the stroke without
      // writing ever waiting for a save.
      if (_IS_NEXTCLOUD) this.liveRefresh?.whenIdle(() => this.strokeManager?.forceSave());

      if (stroke.type === "marker") {
        this._updateNavigatorSubjects();
      }
    }

    // After stroke is finished, check if a deferred update is pending. It waits
    // for the user to pause (the next stroke usually follows at once).
    if (this.pendingLiveUpdate) {
      if (this.liveRefresh) {
        this.liveRefresh.soon();
      } else {
        this.pendingLiveUpdate = false;
        console.log("[NoteCanvas] Applying deferred live update after stroke end.");
        this.applyLiveUpdate().catch((err) => {
          console.error("Failed to apply deferred live update:", err);
        });
      }
    }
  }

  /**
   * Handle keyboard events
   * @private
   */
  _onKeyDown(e) {
    // Every shortcut here changes the note
    if (this.readOnly) return;

    // Undo: Ctrl+Z (or Cmd+Z on Mac)
    if ((e.ctrlKey || e.metaKey) && e.key === "z" && !e.shiftKey) {
      e.preventDefault();
      this.undo();
      return;
    }

    // Redo: Ctrl+Y or Ctrl+Shift+Z (or Cmd+Shift+Z on Mac)
    if ((e.ctrlKey || e.metaKey) && (e.key === "y" || (e.key === "z" && e.shiftKey))) {
      e.preventDefault();
      this.redo();
      return;
    }

    // Paste: Ctrl+V — only on canvas modes (text mode lets the browser/editor handle it)
    if ((e.ctrlKey || e.metaKey) && e.key === "v" && this.mode !== "text") {
      if (AppClipboard.canPasteInMode(this.mode)) {
        e.preventDefault();
        const center = this._getViewportCenter();
        this._pasteAtContentPoint(center.x, center.y);
      }
      return;
    }

    // Delete/Backspace: delete selected media (not in text mode — let editor handle it)
    if (this.mode !== "text" && (e.key === "Delete" || e.key === "Backspace")) {
      if (this.selectedMediaId) {
        this.deleteSelectedMedia();
      }
    }
  }

  /**
   * Start long press detection
   * @private
   */
  _startLongPress(item, clientX, clientY) {
    this._clearLongPress();
    this.longPressStart = { x: clientX, y: clientY };
    this.longPressTimer = setTimeout(() => {
      this._triggerLongPress(item);
    }, 500); // 500ms for long press
  }

  /**
   * Clear long press state
   * @private
   */
  _clearLongPress() {
    if (this.longPressTimer) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
    this.longPressStart = null;
    this._clearCanvasLongPress();
  }

  /**
   * Check if movement exceeds threshold for long press
   * @private
   */
  _checkLongPressMove(clientX, clientY) {
    if (!this.longPressStart) return;
    const dist = Math.sqrt(
      (clientX - this.longPressStart.x) ** 2 + (clientY - this.longPressStart.y) ** 2,
    );
    if (dist > 10) {
      // 10px threshold
      this._clearLongPress();
    }
    this._checkCanvasLongPressMove(clientX, clientY);
  }

  /**
   * Start a canvas-level long press for the paste menu (separate from media long-press).
   * @private
   */
  _startCanvasLongPress(clientX, clientY) {
    this._clearCanvasLongPress();
    this._canvasLongPressStart = { x: clientX, y: clientY };
    this._canvasLongPressTimer = setTimeout(() => {
      this._canvasLongPressTimer = null;
      this._canvasLongPressStart = null;
      this._textTapCancelled = true;
      this._showPasteMenu(clientX, clientY);
    }, 500);
  }

  /** @private */
  _clearCanvasLongPress() {
    if (this._canvasLongPressTimer) {
      clearTimeout(this._canvasLongPressTimer);
      this._canvasLongPressTimer = null;
    }
    this._canvasLongPressStart = null;
  }

  /** @private */
  _checkCanvasLongPressMove(clientX, clientY) {
    if (!this._canvasLongPressStart) return;
    const dist = Math.sqrt(
      (clientX - this._canvasLongPressStart.x) ** 2 + (clientY - this._canvasLongPressStart.y) ** 2,
    );
    // 3px threshold — cancel on any real movement so slow pans don't trigger the paste menu
    if (dist > 3) {
      this._clearCanvasLongPress();
    }
  }

  /**
   * Trigger long press action (select item)
   * @private
   */
  /**
   * Select a media item by id (used by the option menu's "Select" action).
   * Promotes the image to the selected state so move/resize handles appear.
   * @private
   */
  _selectMediaById(id) {
    const item = this.mediaManager.getItems().find((i) => i.id === id);
    if (!item) return;
    this.selectedMediaId = item.id;
    this.renderer.setSelectedMedia(item.id);
    this._updateMediaOverlay();
    if (this.strokeManager.currentStroke) {
      this.strokeManager.cancelCurrentStroke();
      this.renderer.forceRedraw();
    }
  }

  /**
   * Viewport pointermove: drive the image hover affordance (mouse only).
   * @private
   */
  _onPointerMoveHover(e) {
    if (e.pointerType !== "mouse" || this.readOnly) return;
    // Coalesce to one hit-test per frame.
    this._pendingHoverEvent = e;
    if (this._hoverRafId) return;
    this._hoverRafId = requestAnimationFrame(() => {
      this._hoverRafId = null;
      const ev = this._pendingHoverEvent;
      this._pendingHoverEvent = null;
      if (ev) this._updateMediaHover(ev);
    });
  }

  /**
   * Viewport pointerleave: drop the hover button when the mouse leaves the canvas.
   * @private
   */
  _onPointerLeaveHover(e) {
    if (e.pointerType !== "mouse") return;
    if (this.mediaOverlay?.isHovering()) {
      this.mediaOverlay.hide();
    }
  }

  /**
   * Update the mouse-hover option button for images. Mouse only — touch keeps
   * long-press. Shows the ⋮ button on the image under the cursor so mouse users
   * have a discoverable way to reach selection/actions.
   * @private
   */
  _updateMediaHover(e) {
    if (!this.mediaOverlay) return;
    if (e.pointerType !== "mouse") return;
    // Don't interfere while an image is selected or being dragged.
    if (this.selectedMediaId || this.mediaDragState) return;

    // Keep the button while the pointer is over the overlay itself.
    if (this.mediaOverlay.containsTarget(e.target)) return;

    const { x, y } = this.inputHandler.getContentCoordinates(e.clientX, e.clientY);
    const hitItem = this.mediaManager.hitTest(x, y);

    if (hitItem && hitItem.type !== "pdf-page") {
      if (this.mediaOverlay.getActiveMediaId() !== hitItem.id || !this.mediaOverlay.isHovering()) {
        const scrollLeft = this.scroller.getScrollLeft();
        const scrollTop = this.scroller.getScrollTop();
        const viewport = this.scroller.getViewportElement().getBoundingClientRect();
        const viewportWidth = this.scroller.getViewportSize().width;
        const scaledContentWidth = this.maxContentWidth * this.zoomScale;
        const offsetX =
          scaledContentWidth < viewportWidth ? (viewportWidth - scaledContentWidth) / 2 : 0;
        this.mediaOverlay.showForHover(
          hitItem,
          this.zoomScale,
          scrollLeft,
          scrollTop,
          viewport,
          offsetX,
        );
      }
    } else if (this.mediaOverlay.isHovering()) {
      this.mediaOverlay.hide();
    }
  }

  _triggerLongPress(item) {
    this.longPressTimer = null;
    // Selecting an image is what this press did: the text layer must not take it as a tap
    this._textTapCancelled = true;

    // Select the item
    this.selectedMediaId = item.id;
    this.renderer.setSelectedMedia(item.id);
    this._updateMediaOverlay();

    // Cancel current stroke if drawing
    if (this.strokeManager.currentStroke) {
      this.strokeManager.cancelCurrentStroke();
      this.renderer.forceRedraw(); // Clear the partial stroke
    }

    // Note: We don't automatically start dragging here to avoid jumps.
    // The user sees the selection border and can then drag.
  }

  /**
   * Handle media interaction at a point (shared logic for stroke and nav handlers)
   * @private
   * @param {number} x - Content X coordinate
   * @param {number} y - Content Y coordinate
   * @param {number} clientX - Screen X coordinate (for long press)
   * @param {number} clientY - Screen Y coordinate (for long press)
   * @returns {{ consumed: boolean, startedDrag: boolean }} Result of interaction check
   */
  _handleMediaInteraction(x, y, clientX, clientY) {
    // Selecting media is how it gets moved, cropped and deleted
    if (this.readOnly) return { consumed: false };
    const hitItem = this.mediaManager.hitTest(x, y);

    // Check handles first
    let hitHandle = null;
    if (this.selectedMediaId) {
      const selectedItem = this.mediaManager.getItems().find((i) => i.id === this.selectedMediaId);
      if (selectedItem) {
        hitHandle = this._getMediaHandleAtPoint(x, y, selectedItem);
      }
    }

    // Case 1: Interacting with an already selected item -> Start drag
    if (hitHandle || (hitItem && hitItem.id === this.selectedMediaId)) {
      const item = hitHandle
        ? this.mediaManager.getItems().find((i) => i.id === this.selectedMediaId)
        : hitItem;
      this.mediaDragState = {
        item: item,
        mode: hitHandle ? (hitHandle === "rotate" ? "rotate" : "resize") : "move",
        handle: hitHandle,
        startX: x,
        startY: y,
        initialX: item.x,
        initialY: item.y,
        initialWidth: item.width,
        initialHeight: item.height,
        initialRotation: item.rotation || 0,
        centerX: item.x + item.width / 2,
        centerY: item.y + item.height / 2,
      };
      return { consumed: true, startedDrag: true };
    }

    // Case 2: Clicking outside selected item -> Deselect
    if (this.selectedMediaId && (!hitItem || hitItem.id !== this.selectedMediaId)) {
      this.selectedMediaId = null;
      this.renderer.setSelectedMedia(null);
      this.mediaOverlay.hide();
    }

    // Case 3: Long press detection on unselected item (but not PDF pages)
    if (hitItem && !this.selectedMediaId && hitItem.type !== "pdf-page") {
      this._startLongPress(hitItem, clientX, clientY);
    }

    return { consumed: false, startedDrag: false };
  }

  /**
   * Check if point hits a media handle
   * @private
   */
  _getMediaHandleAtPoint(x, y, item) {
    const handles = getMediaHandles(item, this.zoomScale);
    // Use larger hit area for touch
    const hitRadius = SELECTION_HANDLE_HIT_AREA / this.zoomScale / 2;

    for (const h of handles) {
      if (Math.abs(x - h.x) <= hitRadius && Math.abs(y - h.y) <= hitRadius) {
        return h.key;
      }
    }
    return null;
  }

  /**
   * Handle media transform (move/resize/rotate)
   * @private
   */
  _handleMediaTransformMove(x, y) {
    const state = this.mediaDragState;
    const item = state.item;

    // This mutates item geometry in place rather than going through
    // MediaManager.updateItem(), so bump the version explicitly — the
    // renderer's cached PDF page bounds are keyed on it.
    this.mediaManager.version++;

    if (state.mode === "move") {
      const dx = x - state.startX;
      const dy = y - state.startY;
      item.x = state.initialX + dx;
      item.y = state.initialY + dy;
    } else if (state.mode === "rotate") {
      // Calculate angle from center
      const startAngle = Math.atan2(state.startY - state.centerY, state.startX - state.centerX);
      const currentAngle = Math.atan2(y - state.centerY, x - state.centerX);
      const deltaAngle = (currentAngle - startAngle) * (180 / Math.PI);
      item.rotation = (state.initialRotation + deltaAngle) % 360;
    } else if (state.mode === "resize") {
      const dx = x - state.startX;
      const dy = y - state.startY;

      const isLeft = state.handle.includes("w");
      const isTop = state.handle.includes("n");
      const isRight = state.handle.includes("e");
      const isBottom = state.handle.includes("s");

      // Rotate the delta vector by -rotation to align with item axes
      const rad = (-state.initialRotation * Math.PI) / 180;
      const rdx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const rdy = dx * Math.sin(rad) + dy * Math.cos(rad);

      let newWidth = state.initialWidth;
      let newHeight = state.initialHeight;

      if (state.handle.length === 2) {
        // Corner handle: aspect-ratio locked, opposite corner stays pinned
        const ratio = state.initialWidth / state.initialHeight;

        // Compute width change based on the dragged corner direction
        let wChange = 0;
        if (isRight) wChange = rdx;
        else if (isLeft) wChange = -rdx;

        let hChange = 0;
        if (isBottom) hChange = rdy;
        else if (isTop) hChange = -rdy;

        // Use whichever axis moved more to drive aspect-ratio resize
        const change = Math.abs(wChange) > Math.abs(hChange) ? wChange : hChange * ratio;
        newWidth = Math.max(50, state.initialWidth + change);
        newHeight = newWidth / ratio;
      } else {
        // Side handle: adjust one dimension
        if (isRight) newWidth += rdx;
        else if (isLeft) newWidth -= rdx;
        else if (isBottom) newHeight += rdy;
        else if (isTop) newHeight -= rdy;

        newWidth = Math.max(50, newWidth);
        newHeight = Math.max(50, newHeight);
      }

      item.width = newWidth;
      item.height = newHeight;

      const isRotated = Math.abs(item.rotation || 0) % 360 > 0.1;
      if (isRotated) {
        // For rotated items, center-based scaling avoids complex pivot math
        item.x = state.initialX - (newWidth - state.initialWidth) / 2;
        item.y = state.initialY - (newHeight - state.initialHeight) / 2;
      } else {
        // Pin the opposite corner/edge: only move origin when dragging left or top edges
        item.x = isLeft ? state.initialX + (state.initialWidth - item.width) : state.initialX;
        item.y = isTop ? state.initialY + (state.initialHeight - item.height) : state.initialY;
      }
    }
  }

  /**
   * Update media overlay position
   * @private
   */
  _updateMediaOverlay(frame = null) {
    if (!this.mediaOverlay) return;

    // The overlay tracks either the selected image or (mouse only) the hovered one.
    const trackedId = this.selectedMediaId || this.mediaOverlay.getActiveMediaId();
    if (!trackedId) return;

    const item = this.mediaManager.getItems().find((i) => i.id === trackedId);
    if (!item) {
      // Image gone (e.g. deleted) — drop a lingering hover button.
      if (this.mediaOverlay.isHovering()) this.mediaOverlay.hide();
      return;
    }

    const { scrollLeft, scrollTop, offsetX } = frame || this._getFrameContext();
    // Read the rect only once past the early-returns above: getBoundingClientRect
    // forces layout, and on most scroll frames no overlay is shown at all.
    const viewport = this.scroller.getViewportElement().getBoundingClientRect();

    if (this.selectedMediaId) {
      // show() is idempotent and (re)asserts the selected state + visibility.
      this.mediaOverlay.show(item, this.zoomScale, scrollLeft, scrollTop, viewport, offsetX);
    } else {
      // Hover button is already visible (via showForHover); just keep it anchored
      // to the image without changing the overlay's mode.
      this.mediaOverlay.updatePosition(
        item,
        this.zoomScale,
        scrollLeft,
        scrollTop,
        viewport,
        offsetX,
      );
    }
  }

  /**
   * Update selection overlay position
   * @private
   */
  _updateSelectionOverlay(frame = null) {
    const bounds = this.renderer?.selectionBounds;

    if (!this.selectionOverlay?.isVisible && !bounds) return;
    if (!bounds) {
      this.selectionOverlay?.hide();
      return;
    }

    const { scrollLeft, scrollTop, offsetX } = frame || this._getFrameContext();
    // Layout read deferred past the early-returns, as in _updateMediaOverlay.
    const viewport = this.scroller.getViewportElement().getBoundingClientRect();

    if (this.selectionOverlay.isVisible) {
      this.selectionOverlay.updatePosition(
        bounds,
        this.zoomScale,
        scrollLeft,
        scrollTop,
        viewport,
        offsetX,
      );
    } else {
      this.selectionOverlay.show(bounds, this.zoomScale, scrollLeft, scrollTop, viewport, offsetX);
    }
  }

  /**
   * Update task checkbox positions (placeholder for Phase 3)
   * @private
   */
  _updateTaskCheckboxes(frame = null) {
    if (!this.taskCheckboxLayer) return;
    const strokeTasks = this._getStrokeTasks();
    const { scrollLeft, scrollTop, offsetX } = frame || this._getFrameContext();

    this.taskCheckboxLayer.update(
      strokeTasks,
      this.noteData.strokes,
      this.zoomScale,
      scrollLeft,
      scrollTop,
      offsetX,
    );
  }

  /**
   * Stroke-type tasks, cached against the tasks array.
   *
   * This runs on every scroll frame; re-filtering the note's task list each time
   * is pure per-frame garbage. Some call sites replace the array (filter) and
   * others mutate it in place (push/splice), so the key is identity *and*
   * length — a cheap check that self-heals rather than depending on every
   * present and future mutation site remembering to invalidate. Editing a task's
   * `type` in place without changing the length is not a case that occurs: type
   * is assigned at creation.
   * @private
   */
  _getStrokeTasks() {
    const tasks = this.noteData?.tasks;
    if (!tasks || tasks.length === 0) return EMPTY_TASKS;
    if (
      this._strokeTasksSource === tasks &&
      this._strokeTasksSourceLength === tasks.length &&
      this._strokeTasksCache
    ) {
      return this._strokeTasksCache;
    }
    const strokeTasks = tasks.filter((t) => t.type === "stroke");
    this._strokeTasksSource = tasks;
    this._strokeTasksSourceLength = tasks.length;
    this._strokeTasksCache = strokeTasks;
    return strokeTasks;
  }

  /**
   * Mark the currently selected strokes as a task
   * @private
   */
  _markSelectedStrokesAsTask() {
    const selectedIndices = this.renderer.selectedStrokeIndices;
    if (selectedIndices.size === 0) return;

    // Rotated selections have unreliable line detection — treat as a single block.
    // Otherwise detect text lines and group by indentation.
    let taskStrokeGroups; // Array<number[]> of stroke indices per task
    if (this.selectionRotated) {
      taskStrokeGroups = [[...selectedIndices]];
    } else {
      const { lineGroups } = detectStrokeLines(this.noteData.strokes, selectedIndices);
      const indentLevels = detectLineIndentation(this.noteData.strokes, lineGroups);

      taskStrokeGroups = [];
      for (let i = 0; i < lineGroups.length; i++) {
        if (indentLevels[i] === 0 || taskStrokeGroups.length === 0) {
          taskStrokeGroups.push([...lineGroups[i]]);
        } else {
          for (const idx of lineGroups[i]) taskStrokeGroups[taskStrokeGroups.length - 1].push(idx);
        }
      }
    }

    const now = Date.now();
    const tasks = taskStrokeGroups.map((indices) => ({
      id: generateId(),
      type: "stroke",
      strokeIds: indices.map((i) => this.noteData.strokes[i].id),
      status: TASK_STATUS.OPEN,
      priority: TASK_PRIORITY.NONE,
      dueDate: "",
      checked: false,
      created: now,
      modified: now,
    }));

    // Remove any existing stroke tasks that share strokes with the new ones (dedup guard)
    const newStrokeIdSets = tasks.map((t) => new Set(t.strokeIds));
    const displaced = this.noteData.tasks.filter(
      (existing) =>
        existing.type === "stroke" &&
        newStrokeIdSets.some((s) => existing.strokeIds.some((id) => s.has(id))),
    );
    for (const t of displaced) {
      if (!this.noteData.deletedTasks.includes(t.id)) this.noteData.deletedTasks.push(t.id);
    }
    this.noteData.tasks = this.noteData.tasks.filter((t) => !displaced.includes(t));

    for (const task of tasks) this.noteData.tasks.push(task);
    this._saveTasks();

    // Single undoable command for all created tasks
    this.historyManager?.push(new MarkTaskCommand(tasks));

    // Clear selection and overlay
    this.renderer.setSelectedStrokes(new Set(), null);
    this.selectedTaskId = null;
    this.taskSelectionBounds = null;
    this.selectionOverlay?.hide();

    // Update UI
    this._updateTaskCheckboxes();
    this._updateNavigatorSubjects();
  }

  /**
   * Delete the currently selected strokes
   * @private
   */
  _deleteSelectedStrokes() {
    const selectedIndices = Array.from(this.renderer.selectedStrokeIndices);
    if (selectedIndices.length === 0) return;

    const cmd = EraseStrokesCommand.fromIndices(this, selectedIndices);
    cmd.redo(this);
    this.historyManager?.push(cmd);

    this.renderer.setSelectedStrokes(new Set(), null);
    this.selectedTaskId = null;
    this.taskSelectionBounds = null;
    this.selectionOverlay?.hide();

    // Clean up orphaned tasks
    this._cleanupOrphanedTasks();
  }

  /**
   * Copy currently selected strokes to the in-app clipboard and system clipboard (as PNG).
   * @private
   */
  _copySelectedStrokes() {
    const selectedIndices = Array.from(this.renderer.selectedStrokeIndices);
    if (selectedIndices.length === 0) return;

    const bounds = this.renderer.selectionBounds;
    const strokes = selectedIndices.map((i) => this.noteData.strokes[i]);

    // Deep-clone strokes so later edits don't affect clipboard contents
    const cloned = strokes.map((s) => ({
      ...s,
      x: [...s.x],
      y: [...s.y],
      pressure: s.pressure ? [...s.pressure] : [],
      time: s.time ? [...s.time] : [],
    }));

    AppClipboard.copy("strokes", cloned, { ...bounds });

    // Also write PNG to system clipboard for cross-app paste
    this._renderSelectionToPng(strokes, bounds).catch(() => {
      // System clipboard write failed — in-app clipboard still works
    });
  }

  /**
   * Render a set of strokes to an offscreen canvas and write the PNG to the system clipboard.
   * @param {Object[]} strokes
   * @param {{minX:number,minY:number,maxX:number,maxY:number}} bounds - Content coordinates
   * @returns {Promise<void>}
   * @private
   */
  async _renderSelectionToPng(strokes, bounds) {
    const MAX_SIZE = 2000;
    const PADDING = 20; // content-coord padding around strokes

    const rawW = bounds.maxX - bounds.minX + PADDING * 2;
    const rawH = bounds.maxY - bounds.minY + PADDING * 2;
    const scale = Math.min(1, MAX_SIZE / Math.max(rawW, rawH));
    const canvasW = Math.round(rawW * scale);
    const canvasH = Math.round(rawH * scale);

    const offscreen = document.createElement("canvas");
    offscreen.width = canvasW;
    offscreen.height = canvasH;
    const ctx = offscreen.getContext("2d");

    // White background
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvasW, canvasH);

    // Translate so bounds.minX/minY maps to PADDING
    ctx.scale(scale, scale);
    ctx.translate(-bounds.minX + PADDING, -bounds.minY + PADDING);

    const palette = sharedGetThemePalette();
    const markers = strokes.filter((s) => s.type === "marker");
    const pens = strokes.filter((s) => s.type !== "marker");
    for (const s of [...markers, ...pens]) {
      sharedDrawStroke(ctx, s, palette, false, false);
    }

    const blob = await new Promise((resolve) => offscreen.toBlob(resolve, "image/png"));
    if (!blob) return;

    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
  }

  /**
   * Returns the center of the current viewport in content coordinates.
   * @returns {{x: number, y: number}}
   * @private
   */
  _getViewportCenter() {
    const scrollLeft = this.scroller.getScrollLeft();
    const scrollTop = this.scroller.getScrollTop();
    const { width, height } = this.scroller.getViewportSize();
    const x = (scrollLeft + width / 2) / this.zoomScale;
    const y = (scrollTop + height / 2) / this.zoomScale;
    return { x, y };
  }

  /**
   * Show the paste floating menu at a screen position, if the clipboard has
   * content that can be pasted in the current mode.
   * @param {number} clientX
   * @param {number} clientY
   * @private
   */
  _showPasteMenu(clientX, clientY) {
    // A viewer is always in pan mode, where strokes can be pasted otherwise
    if (this.readOnly || !AppClipboard.canPasteInMode(this.mode)) return;

    const { x: contentX, y: contentY } = this.inputHandler.getContentCoordinates(clientX, clientY);

    const viewport = this.scroller.getViewportElement();
    new ContextFloatingMenu(
      viewport,
      [
        {
          label: "Paste",
          icon: getIcon("clipboard", 16),
          action: () => this._pasteAtContentPoint(contentX, contentY),
        },
      ],
      { x: clientX, y: clientY },
    );
  }

  /**
   * Paste clipboard content at the given content-coordinate position.
   * Strokes are centered on the point and auto-selected.
   * @param {number} contentX
   * @param {number} contentY
   * @private
   */
  _pasteAtContentPoint(contentX, contentY) {
    if (this.readOnly) return;
    const item = AppClipboard.paste();
    if (!item) return;

    if (item.type === "strokes") {
      const { data: clonedStrokes, bounds } = item;
      if (!clonedStrokes?.length) return;

      // Compute offset to center pasted strokes on the target point
      const centerX = (bounds.minX + bounds.maxX) / 2;
      const centerY = (bounds.minY + bounds.maxY) / 2;
      const dx = contentX - centerX;
      const dy = contentY - centerY;

      const newIndices = [];
      const newBounds = {
        minX: bounds.minX + dx,
        minY: bounds.minY + dy,
        maxX: bounds.maxX + dx,
        maxY: bounds.maxY + dy,
      };

      for (const src of clonedStrokes) {
        const stroke = {
          ...src,
          id: generateId(),
          x: src.x.map((v) => v + dx),
          y: src.y.map((v) => v + dy),
          pressure: src.pressure ? [...src.pressure] : [],
          time: src.time ? [...src.time] : [],
          _deleted: false,
        };

        const newIndex = this.noteData.strokes.length;
        this.noteData.strokes.push(stroke);
        this.spatialIndex.insert(stroke, newIndex);
        newIndices.push(newIndex);
      }

      this.strokesChanged = true;
      this.strokeManager.markDirty();
      this.strokeManager.forceSave();

      // Switch to lasso mode so pasted strokes can be immediately moved/transformed
      if (this.mode !== "lasso") {
        this._setMode("lasso");
      }

      // Auto-select pasted strokes so the user can immediately move them
      this.renderer.setSelectedStrokes(new Set(newIndices), newBounds);
      this._updateSelectionOverlay();

      this.historyManager?.push(
        new PasteStrokesCommand(
          newIndices.map((i) => this.noteData.strokes[i]),
          newIndices,
        ),
      );

      this.renderer.forceRedraw();
    }
  }

  /**
   * Select strokes associated with a task
   * @private
   */
  _selectTaskStrokes(taskId) {
    if (this.readOnly) return;
    const task = this.noteData.tasks.find((t) => t.id === taskId);
    if (!task || task.type !== "stroke") return;

    const selectedIndices = new Set();
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    let hasStrokes = false;

    task.strokeIds.forEach((id) => {
      const index = this.noteData.strokes.findIndex((s) => s.id === id);
      if (index !== -1) {
        const stroke = this.noteData.strokes[index];
        if (!stroke._deleted && !stroke.isDeleted) {
          selectedIndices.add(index);

          // Calculate bounds
          for (let i = 0; i < stroke.x.length; i++) {
            minX = Math.min(minX, stroke.x[i]);
            maxX = Math.max(maxX, stroke.x[i]);
            minY = Math.min(minY, stroke.y[i]);
            maxY = Math.max(maxY, stroke.y[i]);
          }
          hasStrokes = true;
        }
      }
    });

    if (!hasStrokes) return;

    const bounds = {
      minX: minX - SELECTION_BOUNDS_PADDING,
      minY: minY - SELECTION_BOUNDS_PADDING,
      maxX: maxX + SELECTION_BOUNDS_PADDING,
      maxY: maxY + SELECTION_BOUNDS_PADDING,
    };

    this.selectedTaskId = taskId;

    this.renderer.setSelectedStrokes(selectedIndices, bounds);
    this.taskSelectionBounds = null;
    this.selectionOverlay.setTaskMode(true);
    this._updateSelectionOverlay();
  }

  _removeTaskFromSelectedStrokes() {
    if (!this.selectedTaskId) return;
    // Record deletion so sync can't restore it
    if (!this.noteData.deletedTasks.includes(this.selectedTaskId)) {
      this.noteData.deletedTasks.push(this.selectedTaskId);
    }
    // Remove task (just delete it, strokes remain)
    this.noteData.tasks = this.noteData.tasks.filter((t) => t.id !== this.selectedTaskId);
    this._saveTasks();

    // Clear selection
    this.renderer.setSelectedStrokes(new Set(), null);
    this.selectedTaskId = null;
    this.taskSelectionBounds = null;
    this.selectionOverlay.hide();

    this._updateTaskCheckboxes();
    this._updateNavigatorSubjects();
  }

  /**
   * Toggle task checked status
   * @param {string} taskId
   * @param {boolean} checked
   * @private
   */
  _toggleTask(taskId, checked) {
    const task = this.noteData.tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (this.readOnly) {
      // The checkbox already flipped on screen: put it back
      this._updateTaskCheckboxes();
      this.textEditorLayer?.renderTaskCheckboxes(this.noteData.tasks);
      return;
    }

    task.checked = checked;
    task.status = checked ? TASK_STATUS.DONE : TASK_STATUS.OPEN;
    task.modified = Date.now();
    this._saveTasks();

    this._updateTaskCheckboxes();
    this._updateNavigatorSubjects();

    // Re-render text task checkboxes to reflect the new state
    this.textEditorLayer?.renderTaskCheckboxes(this.noteData.tasks);
  }

  /**
   * Cycle task through states: open -> doing -> done -> open
   * @param {string} taskId
   * @private
   */
  _cycleTaskStatus(taskId) {
    const task = this.noteData.tasks.find((t) => t.id === taskId);
    if (!task) return;

    const currentStatus = normalizeTaskStatus(task);
    const nextStatus = getNextTaskStatus(currentStatus);
    task.status = nextStatus;
    task.checked = isTaskCompleted(nextStatus);
    task.modified = Date.now();
    this._saveTasks();

    this._updateTaskCheckboxes();
    this._updateNavigatorSubjects();

    this.textEditorLayer?.renderTaskCheckboxes(this.noteData.tasks);
  }

  /**
   * Open the Task Properties modal dialog
   * @param {string} taskId
   * @private
   */
  async _openTaskPropertiesDialog(taskId) {
    if (!taskId) return;
    const task = this.noteData.tasks.find((t) => t.id === taskId);
    if (!task) return;

    const { showTaskPropertiesDialog } = await import("../TaskPropertiesDialog.js");
    const updated = await showTaskPropertiesDialog(task, {
      details: deriveTaskDetails(this.noteData, task),
      suggestedTitle: deriveSuggestedTitle(this.noteData, task),
    });
    if (!updated) return;

    task.status = updated.status;
    task.checked = isTaskCompleted(updated.status);
    task.priority = updated.priority;
    task.dueDate = updated.dueDate;
    if (updated.title !== undefined) {
      task.title = updated.title;
      task.label = updated.title;
    }
    task.modified = Date.now();
    this._saveTasks();

    this._updateTaskCheckboxes();
    this._updateNavigatorSubjects();
    this.textEditorLayer?.renderTaskCheckboxes(this.noteData.tasks);
  }

  /**
   * Save tasks to storage
   * @private
   */
  _saveTasks() {
    if (this.readOnly) return;
    if (_IS_NEXTCLOUD) {
      // Coalesced: scratch-erase calls this via _cleanupOrphanedTasks on every
      // gesture, and tasks/deletedTasks are re-sent in full each time. Using the
      // plain writer here queued one uncoalesced GET+PUT per erase, rebuilding
      // the very backlog the stroke path already avoids.
      updateNoteCoalesced(this.noteId, {
        tasks: this.noteData.tasks,
        deletedTasks: this.noteData.deletedTasks,
        ...this._versionFields("tasks"),
      }).catch((e) => console.error("[NoteCanvas] WebDAV tasks save failed:", e));
      return;
    }
    if (this.strokeManager?.worker) {
      let key = null;
      if (isAppUnlocked()) {
        try {
          key = getEncryptionKey();
        } catch (_e) {
          // Key not available
        }
      }
      const versionFields = this._versionFields("tasks");
      this.strokeManager.worker.postMessage({
        type: "SAVE_TASKS",
        noteId: this.noteId,
        tasks: this.noteData.tasks,
        deletedTasks: this.noteData.deletedTasks,
        versionFields,
        key,
      });
    }
  }

  /**
   * Create a text task (called from TextLayer)
   * @param {string} taskId
   * @private
   */
  _createTextTask(taskId) {
    if (this.readOnly) return;
    const now = Date.now();
    const task = {
      id: taskId,
      type: "text",
      strokeIds: [],
      status: TASK_STATUS.OPEN,
      priority: TASK_PRIORITY.NONE,
      dueDate: "",
      checked: false,
      created: now,
      modified: now,
    };
    this.noteData.tasks.push(task);
    this._saveTasks();
    this.historyManager?.push(new MarkTaskCommand(task));
    this._updateNavigatorSubjects();

    // Re-render text task checkboxes, with a timeout to ensure the editor has updated
    setTimeout(() => {
      this.textEditorLayer?.renderTaskCheckboxes(this.noteData.tasks);
    }, 0);
  }

  /**
   * Remove tasks whose strokes are all deleted
   * @private
   */
  _cleanupOrphanedTasks() {
    if (!this.noteData?.tasks) return;

    const activeStrokeIds = new Set(
      this.noteData.strokes.filter((s) => !s._deleted && !s.isDeleted).map((s) => s.id),
    );

    const before = this.noteData.tasks.length;
    const deletedTasks = this.noteData.deletedTasks || [];
    this.noteData.tasks = this.noteData.tasks.filter((t) => {
      if (t.type !== "stroke") return true;
      const orphaned = !t.strokeIds.some((id) => activeStrokeIds.has(id));
      if (orphaned && !deletedTasks.includes(t.id)) deletedTasks.push(t.id);
      return !orphaned;
    });
    this.noteData.deletedTasks = deletedTasks;

    if (this.noteData.tasks.length !== before) {
      this._saveTasks();
      this._updateTaskCheckboxes();
      this._updateNavigatorSubjects();
    }
  }

  /**
   * Delete the currently selected media item
   */
  async deleteSelectedMedia(id = null) {
    if (this.readOnly) return;
    const targetId = id || this.selectedMediaId;
    if (!targetId) return;

    // Find item to get fileId before removing
    const item = this.mediaManager.getItems().find((i) => i.id === targetId);

    if (!item) {
      return;
    }

    // Record undo command BEFORE deleting (need full item data)
    this.historyManager?.push(new DeleteMediaCommand([{ ...item }]));

    // Track deleted media ID
    this.noteData.deletedMedia.push(targetId);

    // Remove from manager
    this.mediaManager.removeItem(targetId);
    this.selectedMediaId = null;
    this.renderer.setSelectedMedia(null);
    this.mediaOverlay.hide();

    // Clean up PDF text layer if this was a PDF page
    if (item.type === "pdf-page" && this.pdfTextLayerManager) {
      this.pdfTextLayerManager.onPageRemoved(targetId);
    }

    // Save changes to note structure
    await this._saveMediaChanges();

    // Note: We do NOT delete binary files on user delete action
    // This allows undo to restore the media. Files are cleaned up separately.

    // destroy() may have run during the await — guard the renderer.
    this.renderer?.forceRedraw();
  }

  /**
   * Crop the selected media item
   */
  async cropSelectedMedia(id) {
    const item = this.mediaManager.getItems().find((i) => i.id === id);
    const img = this.mediaManager.getImage(item?.fileId);

    if (!item || !img) return;

    // Capture original state for undo
    const originalFileId = item.fileId;
    const originalDimensions = { width: item.width, height: item.height };

    const cropper = new ImageCropper();
    const blob = await cropper.show(img);

    if (blob) {
      // Save new file
      const newFileId = await saveFile(blob);

      // Update item
      // We need to update width/height to match new aspect ratio but keep same display width?
      // Or reset to natural size? Let's keep width and adjust height.
      const newImg = new Image();
      newImg.src = URL.createObjectURL(blob);
      await new Promise((r) => {
        newImg.onload = r;
      });

      const ratio = newImg.height / newImg.width;
      const newHeight = item.width * ratio;

      // Record undo command BEFORE applying changes
      this.historyManager?.push(
        new CropImageCommand(id, originalFileId, originalDimensions, newFileId, {
          width: item.width,
          height: newHeight,
        }),
      );

      this.mediaManager.updateItem(id, {
        fileId: newFileId,
        height: newHeight,
      });

      this._saveMediaChanges();
      this.renderer.forceRedraw();
      this._updateMediaOverlay();
    }
  }

  /**
   * Fit the selected image to the page it is mainly on, keeping its
   * aspect ratio and rotation and snapping its visual top-left to (0, 0) on
   * that page.
   * @param {string} id - Media item ID
   */
  fitSelectedMediaToPage(id) {
    if (this.readOnly) return;
    const item = this.mediaManager?.getItems().find((i) => i.id === id);
    if (!item || item.type !== "image") return;

    const fitted = fitRectToPage(item, this.maxContentWidth, {
      format: this._virtualPageFormat(),
      pageItems: this.pagesInOrder(),
    });
    if (!fitted) return;

    const unchanged =
      Math.abs(item.x - fitted.x) < 0.01 &&
      Math.abs(item.y - fitted.y) < 0.01 &&
      Math.abs(item.width - fitted.width) < 0.01 &&
      Math.abs(item.height - fitted.height) < 0.01;
    if (unchanged) return;

    const initialState = {
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height,
      rotation: item.rotation || 0,
    };
    const finalState = {
      x: fitted.x,
      y: fitted.y,
      width: fitted.width,
      height: fitted.height,
      rotation: fitted.rotation,
    };

    this.historyManager?.push(new TransformMediaCommand(id, initialState, finalState));
    this.mediaManager.updateItem(id, finalState);

    const needed = Math.max(this._contentBottom(), fitted.pageBottom) + CONTENT_PADDING_BELOW;
    if (needed > this.contentHeight) {
      this._expandCanvas(needed - this.contentHeight);
    }

    this._saveMediaChanges();
    this.renderer.forceRedraw();
    this._updateMediaOverlay();
  }

  moveSelectedMediaToFront(id) {
    // Find original index for undo
    const items = this.mediaManager.getItems();
    const originalIndex = items.findIndex((i) => i.id === id);

    if (originalIndex !== -1 && originalIndex !== items.length - 1) {
      this.historyManager?.push(new ReorderMediaCommand(id, "front", originalIndex));
    }

    this.mediaManager.moveItemToFront(id);
    this._saveMediaChanges();
    this.renderer.forceRedraw();
    this._updateMediaOverlay();
  }

  moveSelectedMediaToBack(id) {
    // Find original index for undo
    const items = this.mediaManager.getItems();
    const originalIndex = items.findIndex((i) => i.id === id);

    if (originalIndex !== -1 && originalIndex !== 0) {
      this.historyManager?.push(new ReorderMediaCommand(id, "back", originalIndex));
    }

    this.mediaManager.moveItemToBack(id);
    this._saveMediaChanges();
    this.renderer.forceRedraw();
    this._updateMediaOverlay();
  }

  /**
   * Persist media changes, coalescing rapid calls.
   *
   * While a save is in flight, further calls just flag the state dirty; the
   * active runner then performs exactly one trailing save after it finishes.
   * Each run snapshots the *current* media state, so the trailing run always
   * reflects the latest edits (and its cleanup uses up-to-date validFileIds).
   *
   * Returns a promise that resolves when a run covering this call has completed,
   * so awaiting callers (e.g. PDF import) still block until their data is durable.
   * @param {(current:number,total:number)=>void} [onProgress] - upload progress
   *   for the run that actually executes (used by the PDF import dialog).
   */
  _saveMediaChanges(onProgress) {
    if (this.readOnly) return Promise.resolve();
    if (!this.noteId || !this.mediaManager || !this.noteData) return Promise.resolve();

    if (onProgress) this._mediaSaveProgress = onProgress;

    // A runner is already active — flag a trailing pass and ride its promise.
    if (this._mediaSaveRunning) {
      this._mediaSaveDirty = true;
      return this._mediaSaveRunning;
    }

    // Capture the identity of what is being saved ONCE, when the runner starts.
    // destroy() nulls this.noteId/noteData/mediaManager while a save is in
    // flight; re-reading them per iteration made the drain loop exit early and
    // silently drop the trailing pass — which is exactly the pass that carries a
    // just-resolved image placeholder. The captured objects stay valid because
    // destroy() only drops the canvas's references, it does not mutate them.
    const ctx = {
      noteId: this.noteId,
      noteData: this.noteData,
      mediaManager: this.mediaManager,
    };

    // Start a runner that drains dirty passes, then clears itself.
    this._mediaSaveRunning = (async () => {
      try {
        do {
          this._mediaSaveDirty = false;
          const progress = this._mediaSaveProgress;
          this._mediaSaveProgress = null;
          await this._runMediaSave(progress, ctx);
        } while (this._mediaSaveDirty);
      } catch (e) {
        // Log rather than reject: destroy() awaits this promise in a Promise.all,
        // and a rejection there would abort the close sequence before it
        // dispatches datachange and runs syncOnNoteClose.
        console.error("[NoteCanvas] Media save failed:", e);
      } finally {
        this._mediaSaveRunning = null;
      }
    })();
    return this._mediaSaveRunning;
  }

  /**
   * Perform a single media-save pass (snapshot → upload → JSON → cleanup).
   * @param {(current:number,total:number)=>void} [onProgress]
   * @param {{noteId:string,noteData:Object,mediaManager:Object}} [ctx] - Identity
   *   captured when the runner started. Passed in rather than read from `this`
   *   so a destroy() mid-save cannot corrupt paths or abort the pass.
   */
  async _runMediaSave(onProgress, ctx) {
    const noteId = ctx?.noteId ?? this.noteId;
    const noteData = ctx?.noteData ?? this.noteData;
    const mediaManager = ctx?.mediaManager ?? this.mediaManager;
    if (!noteId || !mediaManager || !noteData) return;
    this.mediaChanged = true;
    const items = mediaManager.getItems();
    // Placeholders for an in-flight insert have no fileId yet — persisting one
    // would write a media entry pointing at nothing, which survives a crash or a
    // note close mid-insert and renders as a permanently blank image. They are
    // added back by resolvePendingItem() once their file exists, which triggers
    // its own save.
    const persistableItems = items.filter((i) => !i.pending);
    // Strip non-serializable properties (renderable, loading, error) before sending to worker
    // These are runtime-only properties used for rendering, not persisted data
    // (the one list of them: noteMerge's storedMedia)
    const liveCopies = storedMedia(persistableItems);
    // The persisted view is a deep copy of its own. The live list below becomes
    // `liveCopies`, and the renderer keeps writing `renderable` (a canvas) onto
    // those objects, also during the awaits of the upload pass; sending them
    // would fail to clone ("HTMLCanvasElement object could not be cloned") and
    // lose the change, which new pages (many items rendering at once) made certain.
    const serializableMedia = structuredClone(liveCopies);
    noteData.media = serializableMedia;
    // setItems replaces the live list with these copies, so any pending
    // placeholder must be carried over — dropping it would erase the spinner
    // mid-insert and leave resolvePendingItem() with nothing to resolve. Kept
    // out of noteData.media, which is the persisted view.
    const pendingItems = items.filter((i) => i.pending);
    mediaManager.setItems(pendingItems.length > 0 ? [...liveCopies, ...pendingItems] : liveCopies);

    if (_IS_NEXTCLOUD) {
      // Stamped now, before the uploads: the editor may change more meanwhile
      const versionFields = this._versionFields("media");
      const notebookId = noteData.notebookId ?? null;
      // Upload only the files the server does not hold yet, each once: pdf-page
      // items share their PDF's fileId, and a file never changes under its id,
      // so the note's PDFs are not sent again on every media save (pdf_pages_design.md
      // §3). Listed once per save.
      const missing = await missingNoteMedia(noteId, notebookId, [
        noteData.pdfSource,
        ...serializableMedia.map((i) => i.fileId),
      ]);
      // Phases reported to onProgress: each upload, the note JSON save, and the
      // orphan cleanup. Report each phase BEFORE it starts so the dialog reflects
      // the in-flight work (a large PDF upload is slow and otherwise leaves the
      // label frozen on the previous phase). step is 1-based.
      const totalSteps = missing.length + 2;
      let step = 0;
      for (const fileId of missing) {
        onProgress?.(++step, totalSteps);
        const blob = await getFile(fileId);
        if (blob) {
          await saveMediaForNote(blob, fileId, noteId, notebookId).catch((e) =>
            console.error("[NoteCanvas] WebDAV media upload failed:", fileId, e),
          );
        }
      }
      onProgress?.(++step, totalSteps);
      await updateNote(noteId, {
        media: serializableMedia,
        deletedMedia: noteData.deletedMedia,
        pdfSource: noteData.pdfSource,
        ...versionFields,
      }).catch((e) => console.error("[NoteCanvas] WebDAV media save failed:", e));

      // Delete server binaries no longer referenced. Include recording fileIds
      // (saved via a separate path) so we don't delete live recordings.
      onProgress?.(++step, totalSteps);
      // Read the media list LIVE rather than reusing the snapshot: an insert that
      // resolved during the awaits above has already uploaded its binary, and the
      // snapshot predates it. Cleaning up against the stale list would delete that
      // binary off the server as an "orphan" — the note then reopens with a
      // permanently blank image, which is unrecoverable rather than merely stale.
      // Pending placeholders are included too: their upload may be in flight.
      const liveFileIds = mediaManager.getItems().map((i) => i.fileId);
      const validFileIds = [
        ...serializableMedia.map((i) => i.fileId),
        ...liveFileIds,
        noteData.pdfSource,
        ...(noteData.recordings ?? []).filter((r) => !r.deleted).map((r) => r.fileId),
        // What an undo or redo can bring back (pdf_pages_design.md D12): deleting it
        // here would also drop it from the file cache, and the restored item
        // would stay blank for good
        ...(this.historyManager?.referencedFileIds() ?? []),
      ].filter(Boolean);
      await cleanupNoteMedia(noteId, notebookId, validFileIds).catch((e) =>
        console.error("[NoteCanvas] WebDAV orphan media cleanup failed:", e),
      );
    } else {
      // Use StrokeManager (which uses StorageWorker) to save media updates
      // This prevents race conditions between stroke saving and media saving
      this.strokeManager.saveMedia({
        media: serializableMedia,
        deletedMedia: noteData.deletedMedia,
        pdfSource: noteData.pdfSource,
      });
    }
  }

  /**
   * Detect if a stroke is a scratch-out gesture
   * Definition: At least 3 horizontal segments (Back-Forth-Back)
   * @private
   */
  _isScratchGesture(stroke) {
    if (!stroke || stroke.x.length < SCRATCH_MIN_POINTS) return false;

    // Disable scratch-out for marker pens
    if (stroke.type === "marker") return false;

    // 1. Calculate bounds and total path length
    let minX = stroke.x[0],
      maxX = stroke.x[0],
      minY = stroke.y[0],
      maxY = stroke.y[0];
    let totalLength = 0;

    for (let i = 1; i < stroke.x.length; i++) {
      minX = Math.min(minX, stroke.x[i]);
      maxX = Math.max(maxX, stroke.x[i]);
      minY = Math.min(minY, stroke.y[i]);
      maxY = Math.max(maxY, stroke.y[i]);

      const dx = stroke.x[i] - stroke.x[i - 1];
      const dy = stroke.y[i] - stroke.y[i - 1];
      totalLength += Math.sqrt(dx * dx + dy * dy);
    }

    const width = maxX - minX;
    const height = maxY - minY;
    const diag = Math.sqrt(width * width + height * height);

    // Minimum size threshold to avoid accidental triggers on small letters
    if (width < SCRATCH_MIN_SIZE && height < SCRATCH_MIN_SIZE) return false;

    // Density check: Scratch-out has high ink-to-area ratio (vs straight line or simple curve)
    // Letters like 'Z' or 'M' usually have ratio < threshold. Scratches usually > threshold.
    if (diag === 0 || totalLength / diag < SCRATCH_DENSITY_THRESHOLD) return false;

    // 2. Analyze direction changes in primary axis (Horizontal or Vertical)
    const isHorizontal = width > height;
    const primaryValues = isHorizontal ? stroke.x : stroke.y;

    let changes = 0;
    let currentDir = 0;
    let lastVal = primaryValues[0];

    for (let i = 1; i < primaryValues.length; i++) {
      const d = primaryValues[i] - lastVal;
      if (Math.abs(d) > SCRATCH_DIRECTION_THRESHOLD) {
        const dir = Math.sign(d);
        if (currentDir !== 0 && dir !== currentDir) {
          changes++;
        }
        currentDir = dir;
        lastVal = primaryValues[i];
      }
    }

    // Require minimum direction changes to avoid false positives like 'M', 'W', 'Z'
    return changes >= SCRATCH_MIN_DIRECTION_CHANGES;
  }

  /**
   * Erase strokes covered by the scratch gesture
   * @private
   */
  _handleScratchErase(gestureStroke) {
    // Calculate bounds of the gesture
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;

    for (let i = 0; i < gestureStroke.x.length; i++) {
      minX = Math.min(minX, gestureStroke.x[i]);
      maxX = Math.max(maxX, gestureStroke.x[i]);
      minY = Math.min(minY, gestureStroke.y[i]);
      maxY = Math.max(maxY, gestureStroke.y[i]);
    }

    // Add padding to catch small nearby strokes (like 'i' dots)
    const eraseRect = {
      minX: minX - SCRATCH_ERASE_PADDING,
      maxX: maxX + SCRATCH_ERASE_PADDING,
      minY: minY - SCRATCH_ERASE_PADDING,
      maxY: maxY + SCRATCH_ERASE_PADDING,
    };

    // Use lasso logic to find strokes fully contained in the (rectangular) erase area
    // We create a polygon from the rect to reuse _findStrokesInPolygon logic
    const polygon = [
      { x: eraseRect.minX, y: eraseRect.minY },
      { x: eraseRect.maxX, y: eraseRect.minY },
      { x: eraseRect.maxX, y: eraseRect.maxY },
      { x: eraseRect.minX, y: eraseRect.maxY },
    ];

    // Find strokes. Note: _findStrokesInPolygon checks if stroke is FULLY inside.
    // For a scratch-out, usually we want to delete anything we scribbled over.
    // However, checking intersection is expensive. Checking "fully inside bounding box of scratch"
    // is a safe and performant approximation if the user scribbles widely enough.
    // If we want "intersects", we'd need a different query.
    // Let's stick to "fully inside the expanded bounding box" for safety and performance.
    const { selectedIndices } = this._findStrokesInPolygon(polygon, eraseRect);

    if (selectedIndices.size > 0) {
      // Collect erased strokes for undo command
      const erasedStrokes = [];

      selectedIndices.forEach((index) => {
        const s = this.noteData.strokes[index];
        if (s) {
          s._deleted = true;
          // Drop from the index: it tracks live strokes only, so an erased
          // stroke left in a bucket costs every subsequent query.
          this.spatialIndex.remove(index);
          erasedStrokes.push({ index, id: s.id });
          if (s.id) this.noteData.deletedStrokes.push(s.id);
        }
      });

      // Record undo command for scratch erase
      if (erasedStrokes.length > 0) {
        this.historyManager?.push(new EraseStrokesCommand(erasedStrokes));
      }

      this.strokesChanged = true;
      this.strokeManager.markDirty();
      this.strokeManager.forceSave();
      this.renderer.forceRedraw();
      this._cleanupOrphanedTasks();
    }
  }

  /**
   * Handle end of lasso selection
   * @private
   */
  _handleLassoEnd() {
    if (this.lassoPoints.length < 3) return;

    // Convert screen points to content coordinates
    const polygon = this._convertLassoToContentCoords();
    const lassoBounds = this._calculatePolygonBounds(polygon);

    // Find strokes fully contained within the lasso polygon
    const { selectedIndices, selectionBounds } = this._findStrokesInPolygon(polygon, lassoBounds);

    this.renderer.setSelectedStrokes(selectedIndices, selectionBounds);
    this.lassoPoints = [];

    this.selectedTaskId = null;
    this.taskSelectionBounds = null;
    this.selectionOverlay.setTaskMode(false);

    // Detect text lines + indentation and show debug visualization
    this.selectionRotated = false;
    if (selectedIndices.size > 0) {
      const { separatorYs, lineGroups } = detectStrokeLines(this.noteData.strokes, selectedIndices);
      const indentLevels = detectLineIndentation(this.noteData.strokes, lineGroups);
      this.renderer.setLineSeparators(separatorYs, indentLevels);
    } else {
      this.renderer.setLineSeparators([], []);
    }

    // Show selection overlay if strokes are selected
    if (selectionBounds && selectedIndices.size > 0) {
      this._updateSelectionOverlay();
    } else {
      this.selectionOverlay?.hide();
    }
  }

  /**
   * Convert lasso screen points to content coordinates
   * @private
   * @returns {Array<{x: number, y: number}>} Polygon in content coordinates
   */
  _convertLassoToContentCoords() {
    const rect = this.scroller.getViewportElement().getBoundingClientRect();
    const scrollLeft = this.scroller.getScrollLeft();
    const scrollTop = this.scroller.getScrollTop();
    const zoom = this.zoomScale;

    // Calculate offset (centering) to match InputHandler logic
    const viewportWidth = this.scroller.getViewportSize().width;
    const scaledContentWidth = this.maxContentWidth * zoom;
    const offsetX =
      scaledContentWidth < viewportWidth ? (viewportWidth - scaledContentWidth) / 2 : 0;

    return this.lassoPoints.map((p) => ({
      x: (p.x - rect.left - offsetX + scrollLeft) / zoom,
      y: (p.y - rect.top + scrollTop) / zoom,
    }));
  }

  /**
   * Calculate bounding box of a polygon
   * @private
   * @param {Array<{x: number, y: number}>} polygon
   * @returns {{minX: number, maxX: number, minY: number, maxY: number}}
   */
  _calculatePolygonBounds(polygon) {
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;

    for (const p of polygon) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y);
      maxY = Math.max(maxY, p.y);
    }

    return { minX, maxX, minY, maxY };
  }

  /**
   * Find all strokes fully contained within a polygon
   * @private
   * @param {Array<{x: number, y: number}>} polygon - Lasso polygon in content coords
   * @param {{minX: number, maxX: number, minY: number, maxY: number}} lassoBounds
   * @returns {{selectedIndices: Set<number>, selectionBounds: Object|null}}
   */
  _findStrokesInPolygon(polygon, lassoBounds) {
    const { minX, maxX, minY, maxY } = lassoBounds;
    const candidates = this.spatialIndex.query(minY, maxY);
    const selectedIndices = new Set();

    let selMinX = Infinity,
      selMaxX = -Infinity,
      selMinY = Infinity,
      selMaxY = -Infinity;
    let hasSelection = false;

    for (const index of candidates) {
      const stroke = this.noteData.strokes[index];
      if (!stroke || stroke._deleted || stroke.isDeleted) continue;

      // Use cached bounds from spatial index
      const strokeBounds = this.spatialIndex.strokeBounds.get(index);
      if (!strokeBounds) continue;

      const { minX: sMinX, maxX: sMaxX, minY: sMinY, maxY: sMaxY } = strokeBounds;

      // Fast fail: stroke bounds must be fully inside lasso bounds
      if (sMinX < minX || sMaxX > maxX || sMinY < minY || sMaxY > maxY) {
        continue;
      }

      // Check if all stroke points are inside the polygon
      if (this._isStrokeFullyInPolygon(stroke, polygon)) {
        selectedIndices.add(index);
        selMinX = Math.min(selMinX, sMinX);
        selMaxX = Math.max(selMaxX, sMaxX);
        selMinY = Math.min(selMinY, sMinY);
        selMaxY = Math.max(selMaxY, sMaxY);
        hasSelection = true;
      }
    }

    const selectionBounds = hasSelection
      ? {
          minX: selMinX - SELECTION_BOUNDS_PADDING,
          minY: selMinY - SELECTION_BOUNDS_PADDING,
          maxX: selMaxX + SELECTION_BOUNDS_PADDING,
          maxY: selMaxY + SELECTION_BOUNDS_PADDING,
        }
      : null;

    return { selectedIndices, selectionBounds };
  }

  /**
   * Check if all points of a stroke are inside a polygon
   * @private
   * @param {Object} stroke - Stroke with x[] and y[] arrays
   * @param {Array<{x: number, y: number}>} polygon
   * @returns {boolean}
   */
  _isStrokeFullyInPolygon(stroke, polygon) {
    for (let i = 0; i < stroke.x.length; i++) {
      if (!this._isPointInPolygon({ x: stroke.x[i], y: stroke.y[i] }, polygon)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Ray-casting algorithm for point in polygon
   * @private
   */
  _isPointInPolygon(point, vs) {
    const x = point.x,
      y = point.y;
    let inside = false;
    for (let i = 0, j = vs.length - 1; i < vs.length; j = i++) {
      const xi = vs[i].x,
        yi = vs[i].y;
      const xj = vs[j].x,
        yj = vs[j].y;

      const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  /**
   * Handle eraser logic
   * @private
   */
  _handleEraser(contentX, contentY, clientX, clientY) {
    // 1. Draw cursor
    const rect = this.scroller.getViewportElement().getBoundingClientRect();
    const screenX = clientX - rect.left;
    const screenY = clientY - rect.top;
    const eraserRadius = this.eraserSize / 2; // Screen pixels (eraserSize is diameter)
    this.renderer.drawEraserCursor(screenX, screenY, eraserRadius, this.eraserMode);

    // 2. Erase strokes
    // Convert screen radius to content radius for hit testing
    const contentRadius = eraserRadius / this.zoomScale;
    const queryPadding = contentRadius;

    // Query potential hits
    const candidates = this.spatialIndex.query(contentY - queryPadding, contentY + queryPadding);

    if (this.eraserMode === "stroke") {
      const newlyErased = [];

      for (const index of candidates) {
        const stroke = this.noteData.strokes[index];
        if (stroke._deleted) continue;
        if (this.eraserHighlighterOnly && stroke.type !== "marker") continue;

        if (this._strokeIntersectsCircle(stroke, contentX, contentY, contentRadius)) {
          stroke._deleted = true;
          // Keep the index live-only — see SpatialIndex.insert().
          this.spatialIndex.remove(index);
          newlyErased.push({ index, id: stroke.id });
          if (stroke.id) {
            this.noteData.deletedStrokes.push(stroke.id);
          }
        }
      }

      if (newlyErased.length > 0) {
        // Add to eraser batch for undo (multiple strokes in one gesture = one undo)
        if (!this._eraserBatch) {
          this._eraserBatch = [];
        }
        this._eraserBatch.push(...newlyErased);

        this.renderer.forceRedraw();
        // Saved once when the gesture ends (_saveErasure), not on every move
        this.strokeManager.markDirty();
        this.strokesChanged = true;
      }
    } else {
      // Part eraser: split strokes in real-time
      if (!this._partEraserOps) {
        this._partEraserOps = [];
      }

      let anyChanged = false;

      for (const index of candidates) {
        const stroke = this.noteData.strokes[index];
        if (stroke._deleted) continue;
        if (this.eraserHighlighterOnly && stroke.type !== "marker") continue;

        // Effective erase radius accounts for the stroke's own half-width so
        // wide markers are hit even when the eraser only overlaps their ink,
        // not their center-line.
        const halfWidth = (stroke.width || 2) / 2;
        const effectiveR = contentRadius + halfWidth;
        const effectiveRSq = effectiveR * effectiveR;

        // Find which point indices are within the effective eraser radius.
        // Test segment-circle intersection: for each segment [i, i+1], if the
        // closest point on the segment to the eraser center is within effectiveR,
        // mark both endpoints as removed.
        const removedSet = new Set();
        const n = stroke.x.length;
        for (let i = 0; i < n; i++) {
          // Test the point itself
          const dx = stroke.x[i] - contentX;
          const dy = stroke.y[i] - contentY;
          if (dx * dx + dy * dy <= effectiveRSq) {
            removedSet.add(i);
          }
          // Test segment to next point
          if (i < n - 1) {
            const ax = stroke.x[i],
              ay = stroke.y[i];
            const bx = stroke.x[i + 1],
              by = stroke.y[i + 1];
            const abx = bx - ax,
              aby = by - ay;
            const acx = contentX - ax,
              acy = contentY - ay;
            const ab2 = abx * abx + aby * aby;
            if (ab2 > 0) {
              const t = Math.max(0, Math.min(1, (acx * abx + acy * aby) / ab2));
              const closestX = ax + t * abx - contentX;
              const closestY = ay + t * aby - contentY;
              if (closestX * closestX + closestY * closestY <= effectiveRSq) {
                removedSet.add(i);
                removedSet.add(i + 1);
              }
            }
          }
        }
        if (removedSet.size === 0) continue;

        // Split and replace in real-time
        const subStrokes = this._splitStrokeByRemovedPoints(stroke, removedSet);

        // Soft-delete original, and drop its index entry — the fragments below
        // replace it. Without this the index accumulates one dead entry per
        // erase stroke for the whole session, which is what made long sessions
        // with erasing progressively slower to render.
        stroke._deleted = true;
        this.spatialIndex.remove(index);
        if (stroke.id && !this.noteData.deletedStrokes.includes(stroke.id)) {
          this.noteData.deletedStrokes.push(stroke.id);
        }

        // Push sub-strokes into noteData.strokes and spatial index
        const subStrokeEntries = subStrokes.map((s) => {
          const subIndex = this.noteData.strokes.length;
          this.noteData.strokes.push(s);
          this.spatialIndex.insert(s, subIndex);
          return { stroke: s, index: subIndex };
        });

        this._partEraserOps.push({
          originalIndex: index,
          originalId: stroke.id,
          subStrokes: subStrokeEntries,
        });

        anyChanged = true;
      }

      if (anyChanged) {
        this.renderer.forceRedraw();
        this.strokeManager.markDirty();
        this.strokesChanged = true;
      }
    }
  }

  /**
   * Commit the eraser batch to history (called when eraser gesture ends)
   * @private
   */
  _commitEraserBatch() {
    if (this._eraserBatch && this._eraserBatch.length > 0) {
      const cmd = new EraseStrokesCommand(this._eraserBatch);
      this.historyManager?.push(cmd);
      this._cleanupOrphanedTasks();
    }
    this._eraserBatch = null;
  }

  /**
   * Save what an eraser gesture removed, once it ends. Saving on every move
   * stamped and merged the whole note per pointer event. The Nextcloud app
   * writes at the user's next pause, as for a drawn stroke.
   * @private
   */
  _saveErasure() {
    if (_IS_NEXTCLOUD) this.liveRefresh?.whenIdle(() => this.strokeManager?.forceSave());
    else this.strokeManager.forceSave();
  }

  _commitPartEraserBatch() {
    if (this._partEraserOps && this._partEraserOps.length > 0) {
      const cmd = new EraseStrokePartsCommand(this._partEraserOps);
      this.historyManager?.push(cmd);
      this._cleanupOrphanedTasks();
    }
    this._partEraserOps = null;
  }

  /**
   * Undo whatever the gesture under way has done so far, without undo history:
   * a stroke being drawn, an erase, a lasso or its transform, an insert space,
   * Used when a second finger turns the gesture into a pinch, and when the
   * editor turns read-only mid-gesture.
   * @private
   */
  _cancelActiveGesture() {
    if (!this.inputHandler?.isDrawing) return;
    this.strokeManager.cancelCurrentStroke();
    if (this.insertSpaceState) {
      // Nothing has been shifted yet (that happens on release), so dropping
      // the state and its indicator is the whole undo. Stay in insert-space
      // mode: the user has not completed the action it was entered for.
      this.insertSpaceState = null;
      this.renderer.clearOverlay();
    }
    if (this.mode === "eraser") {
      this._cancelEraser();
    }
    if (this.mode === "lasso") {
      if (this.transformState) {
        this._cancelTransform();
      } else {
        this.lassoPoints = [];
        this.renderer.clearOverlay();
      }
    }
    this.inputHandler.cancelActiveStroke();
    this.renderer.forceRedraw();
  }

  /** Put a media item being dragged, resized or rotated back where it was. @private */
  _cancelMediaDrag() {
    const state = this.mediaDragState;
    if (!state) return;
    const { item } = state;
    item.x = state.initialX;
    item.y = state.initialY;
    item.width = state.initialWidth;
    item.height = state.initialHeight;
    if (item.rotation !== undefined || state.initialRotation !== 0) {
      item.rotation = state.initialRotation;
    }
    this.mediaDragState = null;
    this.renderer.forceRedraw();
  }

  /**
   * Abort an in-progress eraser gesture without recording undo history — used
   * when a second finger lands mid-erase and the gesture turns out to be a
   * pinch, not erasing. Unlike drawing, eraser damage is applied live as it
   * happens (soft-deletes / stroke splits), so "cancel" means reversing
   * whatever this gesture has done so far via the same command classes used
   * to commit it, just never pushed to history.
   * @private
   */
  _cancelEraser() {
    if (this._eraserBatch?.length > 0) {
      new EraseStrokesCommand(this._eraserBatch).undo(this);
    }
    this._eraserBatch = null;

    if (this._partEraserOps?.length > 0) {
      new EraseStrokePartsCommand(this._partEraserOps).undo(this);
    }
    this._partEraserOps = null;

    this.renderer.clearOverlay();
  }

  /**
   * Split a stroke into sub-strokes by removing a set of point indices.
   * Returns contiguous segments of remaining points (each with at least 2 points).
   * @param {object} stroke
   * @param {Set<number>} removedSet
   * @returns {object[]}
   */
  _splitStrokeByRemovedPoints(stroke, removedSet) {
    const totalPoints = stroke.x.length;
    const subStrokes = [];
    let segmentStart = null;

    for (let i = 0; i <= totalPoints; i++) {
      const isRemoved = i === totalPoints || removedSet.has(i);

      if (!isRemoved && segmentStart === null) {
        segmentStart = i;
      } else if (isRemoved && segmentStart !== null) {
        const length = i - segmentStart;
        if (length >= 2) {
          const subStroke = {
            id: generateId(),
            x: stroke.x.slice(segmentStart, i),
            y: stroke.y.slice(segmentStart, i),
            pressure: stroke.pressure.slice(segmentStart, i),
            time: stroke.time.slice(segmentStart, i),
            colorIndex: stroke.colorIndex,
            width: stroke.width,
            pointerType: stroke.pointerType,
            type: stroke.type,
          };
          // Marker sub-strokes share a groupId so the renderer can draw them
          // as one path, preserving flat alpha (no alpha stacking at joins).
          if (stroke.type === "marker") {
            subStroke.groupId = stroke.groupId || stroke.id;
          }
          subStrokes.push(subStroke);
        }
        segmentStart = null;
      }
    }

    return subStrokes;
  }

  _strokeIntersectsCircle(stroke, cx, cy, r) {
    // Simple bounding box check first
    // (Optimization: SpatialIndex query already did a rough Y check, but X check is needed)
    // For now, just checking points. A proper segment-circle intersection is better but more expensive.
    // Checking if any point is within radius is a fast approximation for high-sample-rate strokes.
    const rSq = r * r;
    return stroke.x.some((x, i) => {
      const dx = x - cx;
      const dy = stroke.y[i] - cy;
      return dx * dx + dy * dy <= rSq;
    });
  }

  /**
   * Check if point is on a resize handle
   * @private
   */
  _getHandleAtPoint(x, y) {
    const bounds = this.renderer.selectionBounds;
    if (!bounds) return null;

    const half = SELECTION_HANDLE_HIT_AREA / this.zoomScale / 2;
    const handles = getSelectionHandles(bounds, this.zoomScale);

    for (const { key, x: hx, y: hy } of handles) {
      if (Math.abs(x - hx) <= half && Math.abs(y - hy) <= half) {
        return key;
      }
    }
    return null;
  }

  /**
   * Check if point is inside selection bounds
   * @private
   */
  _isPointInSelection(x, y) {
    const bounds = this.renderer.selectionBounds;
    if (!bounds) return false;
    return x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY;
  }

  /**
   * Start a move or resize operation
   * @private
   */
  _startTransform(mode, x, y, handle = null) {
    const selectedIndices = Array.from(this.renderer.selectedStrokeIndices);

    // Clone only the coordinate arrays we need (much faster than JSON deep copy)
    const initialStrokes = selectedIndices.map((index) => {
      const stroke = this.noteData.strokes[index];
      return {
        x: stroke.x.slice(),
        y: stroke.y.slice(),
      };
    });

    this.transformState = {
      mode,
      handle,
      startX: x,
      startY: y,
      initialBounds: { ...this.renderer.selectionBounds },
      initialStrokes,
      selectedIndices,
      initialLineSeparators: [...this.renderer.lineSeparators],
      initialLineIndentLevels: [...this.renderer.lineIndentLevels],
    };
  }

  /**
   * Handle move during transform
   * @private
   */
  _handleTransformMove(x, y) {
    const {
      mode,
      handle,
      startX,
      startY,
      initialBounds,
      initialStrokes,
      selectedIndices,
      initialLineSeparators,
      initialLineIndentLevels,
    } = this.transformState;
    const dx = x - startX;
    const dy = y - startY;

    let newBounds = { ...initialBounds };

    if (mode === "move") {
      this._handleMove(dx, dy, newBounds, initialStrokes, selectedIndices);
      // Shift separators by the same dy
      this.renderer.setLineSeparators(
        initialLineSeparators.map((sepY) => sepY + dy),
        initialLineIndentLevels,
      );
    } else if (mode === "resize") {
      this._handleResize(dx, dy, handle, newBounds, initialBounds, initialStrokes, selectedIndices);
      // Scale separator Y positions proportionally within the new bounds
      const oldHeight = initialBounds.maxY - initialBounds.minY;
      const newHeight = newBounds.maxY - newBounds.minY;
      if (oldHeight > 0) {
        this.renderer.setLineSeparators(
          initialLineSeparators.map(
            (sepY) => newBounds.minY + ((sepY - initialBounds.minY) / oldHeight) * newHeight,
          ),
          initialLineIndentLevels,
        );
      }
    } else if (mode === "rotate") {
      newBounds = this._handleRotate(
        x,
        y,
        startX,
        startY,
        initialBounds,
        initialStrokes,
        selectedIndices,
      );
      // Clear separators during rotate — they're no longer meaningful as horizontal lines
      this.renderer.setLineSeparators([], []);
    }

    // Update renderer
    this.renderer.setSelectedStrokes(this.renderer.selectedStrokeIndices, newBounds);
  }

  /**
   * Handle move transform - translate all selected strokes
   * @private
   */
  _handleMove(dx, dy, newBounds, initialStrokes, selectedIndices) {
    newBounds.minX += dx;
    newBounds.maxX += dx;
    newBounds.minY += dy;
    newBounds.maxY += dy;

    // Update strokes in-place for better performance
    selectedIndices.forEach((index, i) => {
      const stroke = this.noteData.strokes[index];
      const initial = initialStrokes[i];
      for (let j = 0; j < stroke.x.length; j++) {
        stroke.x[j] = initial.x[j] + dx;
        stroke.y[j] = initial.y[j] + dy;
      }
    });
  }

  /**
   * Handle resize transform - scale all selected strokes
   * @private
   */
  _handleResize(dx, dy, handle, newBounds, initialBounds, initialStrokes, selectedIndices) {
    // Calculate new bounds based on handle
    if (handle.includes("e")) newBounds.maxX += dx;
    if (handle.includes("w")) newBounds.minX += dx;
    if (handle.includes("s")) newBounds.maxY += dy;
    if (handle.includes("n")) newBounds.minY += dy;

    // Calculate initial dimensions with safety check for zero
    const initialWidth = initialBounds.maxX - initialBounds.minX;
    const initialHeight = initialBounds.maxY - initialBounds.minY;

    // Enforce minimum size constraints
    const minSize = MIN_SELECTION_SIZE / this.zoomScale;
    let newWidth = newBounds.maxX - newBounds.minX;
    let newHeight = newBounds.maxY - newBounds.minY;

    if (newWidth < minSize) {
      if (handle.includes("w")) newBounds.minX = newBounds.maxX - minSize;
      else newBounds.maxX = newBounds.minX + minSize;
      newWidth = minSize;
    }
    if (newHeight < minSize) {
      if (handle.includes("n")) newBounds.minY = newBounds.maxY - minSize;
      else newBounds.maxY = newBounds.minY + minSize;
      newHeight = minSize;
    }

    // Enforce aspect ratio for corner handles
    if (handle.length === 2 && initialHeight > 0) {
      const initialRatio = initialWidth / initialHeight;
      const currentRatio = newWidth / newHeight;

      if (currentRatio > initialRatio) {
        // Too wide, adjust height
        const targetHeight = newWidth / initialRatio;
        if (handle.includes("n")) newBounds.minY = newBounds.maxY - targetHeight;
        else newBounds.maxY = newBounds.minY + targetHeight;
      } else {
        // Too tall, adjust width
        const targetWidth = newHeight * initialRatio;
        if (handle.includes("w")) newBounds.minX = newBounds.maxX - targetWidth;
        else newBounds.maxX = newBounds.minX + targetWidth;
      }
    }

    // Calculate scale factors with division-by-zero protection
    const scaleX = initialWidth > 0 ? (newBounds.maxX - newBounds.minX) / initialWidth : 1;
    const scaleY = initialHeight > 0 ? (newBounds.maxY - newBounds.minY) / initialHeight : 1;

    // Update strokes by scaling
    selectedIndices.forEach((index, i) => {
      const stroke = this.noteData.strokes[index];
      const initial = initialStrokes[i];

      for (let j = 0; j < stroke.x.length; j++) {
        stroke.x[j] = newBounds.minX + (initial.x[j] - initialBounds.minX) * scaleX;
        stroke.y[j] = newBounds.minY + (initial.y[j] - initialBounds.minY) * scaleY;
      }
    });
  }

  /**
   * Handle rotate transform - rotate all selected strokes around center
   * @private
   * @returns {Object} New bounds after rotation
   */
  _handleRotate(x, y, startX, startY, initialBounds, initialStrokes, selectedIndices) {
    const centerX = (initialBounds.minX + initialBounds.maxX) / 2;
    const centerY = (initialBounds.minY + initialBounds.maxY) / 2;

    const startAngle = Math.atan2(startY - centerY, startX - centerX);
    const currentAngle = Math.atan2(y - centerY, x - centerX);
    const angle = currentAngle - startAngle;

    const cos = Math.cos(angle);
    const sin = Math.sin(angle);

    // Rotate strokes and track new bounds
    let rMinX = Infinity,
      rMaxX = -Infinity,
      rMinY = Infinity,
      rMaxY = -Infinity;

    selectedIndices.forEach((index, i) => {
      const stroke = this.noteData.strokes[index];
      const initial = initialStrokes[i];

      for (let j = 0; j < stroke.x.length; j++) {
        const px = initial.x[j] - centerX;
        const py = initial.y[j] - centerY;
        const newX = centerX + px * cos - py * sin;
        const newY = centerY + px * sin + py * cos;
        stroke.x[j] = newX;
        stroke.y[j] = newY;

        // Track bounds while we're iterating
        rMinX = Math.min(rMinX, newX);
        rMaxX = Math.max(rMaxX, newX);
        rMinY = Math.min(rMinY, newY);
        rMaxY = Math.max(rMaxY, newY);
      }
    });

    return {
      minX: rMinX - SELECTION_BOUNDS_PADDING,
      maxX: rMaxX + SELECTION_BOUNDS_PADDING,
      minY: rMinY - SELECTION_BOUNDS_PADDING,
      maxY: rMaxY + SELECTION_BOUNDS_PADDING,
    };
  }

  /**
   * End transform operation
   * @private
   */
  _endTransform() {
    const { selectedIndices, initialStrokes } = this.transformState;

    // Capture final coordinates for undo command
    const finalCoords = selectedIndices.map((index) => {
      const stroke = this.noteData.strokes[index];
      return {
        x: stroke.x.slice(),
        y: stroke.y.slice(),
      };
    });

    // Check if anything actually changed
    const hasChanges = initialStrokes.some((initial, i) => {
      const final = finalCoords[i];
      return initial.x.some((x, j) => x !== final.x[j] || initial.y[j] !== final.y[j]);
    });

    // Record undo command if there were changes
    if (hasChanges) {
      const cmd = new TransformStrokesCommand(selectedIndices, initialStrokes, finalCoords);
      this.historyManager?.push(cmd);
    }

    // Update spatial index (with validation to handle stale references)
    selectedIndices.forEach((index) => {
      const stroke = this.noteData.strokes[index];
      if (!stroke || stroke._deleted) return; // Skip invalid/deleted strokes

      this.spatialIndex.remove(index);
      this.spatialIndex.insert(stroke, index);
    });

    // Recalculate content height if strokes moved down
    const contentBounds = this.spatialIndex.getContentBounds();
    if (contentBounds) {
      const newHeight = Math.max(contentBounds.maxY + 500, this.scroller.getViewportSize().height);
      if (newHeight > this.contentHeight) {
        this._expandCanvas(newHeight - this.contentHeight);
      }
    }

    this.strokeManager.markDirty();
    this.strokeManager.forceSave();
    this.strokesChanged = true;

    // After rotate, line detection is unreliable (rotated strokes span large Y ranges
    // and confuse the density histogram). Treat the whole selection as one block.
    if (this.transformState.mode === "rotate") {
      this.selectionRotated = true;
      this.renderer.setLineSeparators([], []);
    }

    this.transformState = null;

    // Force full redraw to ensure high quality
    this.renderer.forceRedraw();
    this._updateSelectionOverlay();
    this._updateTaskCheckboxes();
  }

  /**
   * Abort an in-progress lasso move/resize/rotate without recording undo
   * history — used when a second finger lands mid-transform and the gesture
   * turns out to be a pinch, not a drag. Restores the strokes' pre-transform
   * coordinates captured by _startTransform() so nothing is left half-moved.
   * @private
   */
  _cancelTransform() {
    if (!this.transformState) return;

    const {
      selectedIndices,
      initialStrokes,
      initialBounds,
      initialLineSeparators,
      initialLineIndentLevels,
    } = this.transformState;
    selectedIndices.forEach((index, i) => {
      const stroke = this.noteData.strokes[index];
      if (!stroke) return;
      stroke.x = initialStrokes[i].x.slice();
      stroke.y = initialStrokes[i].y.slice();
      this.spatialIndex.remove(index);
      this.spatialIndex.insert(stroke, index);
    });

    // _handleTransformMove moved these along with the strokes; without
    // restoring them the selection box (and line separators) would stay at the
    // dragged position, offset from the strokes they describe.
    this.renderer.setSelectedStrokes(this.renderer.selectedStrokeIndices, { ...initialBounds });
    this.renderer.setLineSeparators([...initialLineSeparators], [...initialLineIndentLevels]);

    this.transformState = null;
    this.renderer.forceRedraw();
    this._updateSelectionOverlay();
    this._updateTaskCheckboxes();
  }

  /**
   * Handle wheel events for zoom
   * @private
   */
  _onWheel(e) {
    // Only zoom if Ctrl/Cmd is held
    if (!e.ctrlKey && !e.metaKey) return;

    e.preventDefault();

    // Calculate fixed point relative to viewport
    const rect = this.scroller.getViewportElement().getBoundingClientRect();
    const fixedPoint = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };

    // Calculate new zoom
    const delta = e.deltaY > 0 ? -this.zoomStep : this.zoomStep;
    const newZoom = Math.max(this.minZoom, Math.min(this.maxZoom, this.zoomScale + delta));

    if (newZoom !== this.zoomScale) {
      this.setZoom(newZoom, { fixedPoint });
    }
  }

  /**
   * Handle pointer down for navigation (Pan/Zoom)
   * @private
   */
  _onPointerDownNav(e) {
    // In text mode, let mouse events pass through to the text editor (no pan),
    // unless an image is selected (a pasted image is): the press moves or deselects it
    if (this.mode === "text" && e.pointerType === "mouse" && !this.selectedMediaId) return;

    // Deselect task if clicking outside task UI or selection overlay
    const isTaskInteraction =
      e.target.closest &&
      (e.target.closest(".note-canvas__task-bounding-box") ||
        e.target.closest(".note-canvas__task-checkbox") ||
        e.target.closest(".note-canvas__selection-overlay"));

    if (this.selectedTaskId && !isTaskInteraction) {
      this.renderer.setSelectedStrokes(new Set(), null);
      this.selectedTaskId = null;
      this.taskSelectionBounds = null;
      this.selectionOverlay?.hide();
    }

    // Handle media hit testing for Pan mode
    const { x, y } = this.inputHandler.getContentCoordinates(e.clientX, e.clientY);
    const mediaResult = this._handleMediaInteraction(x, y, e.clientX, e.clientY);

    if (mediaResult.consumed) {
      // Started dragging selected media - consume event to prevent pan
      this._textTapCancelled = true;
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    // Ignore pen inputs for navigation (handled by InputHandler/StrokeManager)
    if (e.pointerType === "pen") return;
    // Allow mouse only if in Pan mode (not draw/eraser mode)
    if (e.pointerType === "mouse" && this.mode !== "pan" && this.mode !== "lasso") return;

    const isTextModeTouch = this.mode === "text" && e.pointerType === "touch";
    // A text-mode touch is a tap for the text layer (place a caret, create a
    // box) only while it stays one: not when it stops a scroll, pans, pinches,
    // or opens the paste menu
    if (isTextModeTouch) {
      this._textTapCancelled = Boolean(this.momentumReqId) || this.activePointers.size > 0;
    }

    // Stop any active momentum scrolling
    if (this.momentumReqId) {
      cancelAnimationFrame(this.momentumReqId);
      this.momentumReqId = null;
    }

    this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // In text mode, delay pointer capture until the user drags beyond a threshold.
    // This lets taps reach the text editor for cursor placement.
    if (isTextModeTouch) {
      this._textModePanState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        target: e.target,
        captured: false,
      };
    } else {
      // Capture pointer to track dragging outside viewport
      try {
        e.target.setPointerCapture(e.pointerId);
      } catch (_err) {
        // Ignore capture errors
      }
    }

    if (this.activePointers.size === 2) {
      this._textTapCancelled = true;
      // A second finger landing while the first is mid-gesture means this was
      // never a single-finger draw/erase/lasso — it's a pinch. Finger 1 already
      // started on touchdown (there's no way to know it'd be a pinch until now),
      // so undo whatever it did so far rather than leaving a stray mark, a
      // partial erase, or a half-dragged selection behind.
      //
      // Only a finger's gesture: a stylus (or mouse) stroke in progress is
      // unrelated to touches landing — typically a resting palm — and must
      // keep going. Cancelling it would also clear isDrawing and let the palm
      // pinch-zoom the page mid-writing.
      if (this.inputHandler?.isDrawing && this.inputHandler.activePointerType === "touch") {
        this._cancelActiveGesture();
      }

      // Hold both fingers on the viewport for the whole pinch. Single-finger
      // capture goes to e.target (so taps on checkboxes/overlays still click),
      // and the stroke cancel above releases finger 1 entirely — in browsers
      // that left one finger's pointermoves undelivered to these listeners, so
      // its stored position went stale and the pinch zoomed instead of panning.
      const viewport = this.scroller.getViewportElement();
      for (const id of this.activePointers.keys()) {
        try {
          viewport.setPointerCapture(id);
        } catch (_err) {
          // Pointer already gone (lifted between events) — nothing to capture
        }
      }

      // Start Pinch
      this._isZooming = true;
      this._pinchFromTouch = false;
      this.lastTouchDistance = this._getPointersDistance();
      this.initialPinchZoom = this.zoomScale;

      // Seed the pan anchor from the two fingers' midpoint so the first move
      // event computes a delta from "now", not from a stale single-finger
      // position (or nothing, if finger 1 never panned at all).
      const iter = this.activePointers.values();
      const p1 = iter.next().value;
      const p2 = iter.next().value;
      this.lastTouchX = (p1.x + p2.x) / 2;
      this.lastTouchY = (p1.y + p2.y) / 2;

      this._clearCanvasLongPress();
    } else if (this.activePointers.size === 1) {
      // Start Pan
      this.lastTouchX = e.clientX;
      this.lastTouchY = e.clientY;
      this.lastMoveTime = Date.now();
      this.velocityX = 0;
      this.velocityY = 0;

      // Start canvas long-press to show paste menu (touch only — right-click handled via contextmenu)
      if (e.pointerType === "touch" && AppClipboard.canPasteInMode(this.mode)) {
        this._startCanvasLongPress(e.clientX, e.clientY);
      }
    }
  }

  /**
   * Handle pointer move for navigation
   * @private
   */
  _onPointerMoveNav(e) {
    // Check long press movement
    if (this.longPressTimer) {
      this._checkLongPressMove(e.clientX, e.clientY);
    } else if (this._canvasLongPressTimer) {
      // Canvas paste long-press: check movement independently (no media item involved)
      this._checkCanvasLongPressMove(e.clientX, e.clientY);
    }

    if (this.mode === "insert-space" && !this.insertSpaceState) {
      const { y } = this.inputHandler.getContentCoordinates(e.clientX, e.clientY);
      this.renderer.drawInsertSpaceIndicator({ startY: y, currentY: y });
    }

    // Handle media dragging in Pan mode
    if (this.mediaDragState) {
      const { x, y } = this.inputHandler.getContentCoordinates(e.clientX, e.clientY);
      this._handleMediaTransformMove(x, y);
      this.renderer.forceRedraw();
      this._updateMediaOverlay();
      return;
    }

    if (!this.activePointers.has(e.pointerId)) return;

    // Prevent panning if currently drawing (prevents palm movements from sliding canvas while writing)
    if (this.inputHandler?.isDrawing) return;

    // Update pointer position
    this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (this.activePointers.size === 2) {
      e.preventDefault();
      // Once touch events have taken over this pinch (_onTouchMoveNav), their
      // positions are authoritative — see the comment there.
      if (this._pinchFromTouch) return;

      // Get two pointer positions without creating intermediate array (reduces GC pressure)
      const iter = this.activePointers.values();
      this._updatePinch(iter.next().value, iter.next().value);
    } else if (this.activePointers.size === 1) {
      // Pan
      // In text mode, allow touch panning (with threshold to distinguish from taps)
      const isTextModeTouch = this.mode === "text" && e.pointerType === "touch";
      if (!isTextModeTouch) {
        // If in manual draw/eraser mode, single touch should draw/erase, not pan.
        // UNLESS stylus mode is active (stylusDetected), then touch always pans.
        if (!this.stylusDetected && this.mode !== "pan" && !this.autoSwitchedToDrawMode) return;
        // Mouse in draw/eraser/lasso mode is handled by InputHandler or ignored
        if (this.mode !== "pan" && e.pointerType === "mouse") return;
      }

      const x = e.clientX;
      const y = e.clientY;

      // In text mode, require a drag threshold before capturing for pan.
      // Below threshold, the touch is a tap for cursor placement.
      if (isTextModeTouch && this._textModePanState && !this._textModePanState.captured) {
        const totalDx = x - this._textModePanState.startX;
        const totalDy = y - this._textModePanState.startY;
        if (totalDx * totalDx + totalDy * totalDy < 64) return; // 8px threshold
        // Exceeded threshold — capture pointer and start panning
        this._textModePanState.captured = true;
        this._textTapCancelled = true;
        try {
          this._textModePanState.target.setPointerCapture(e.pointerId);
        } catch (_err) {
          // Ignore capture errors
        }
        // Clear any text selection that may have started
        window.getSelection()?.removeAllRanges();
        // Reset pan origin to current position to avoid jump
        this.lastTouchX = x;
        this.lastTouchY = y;
        this.lastMoveTime = Date.now();
        return;
      }
      this._panBy(x, y);
    }
  }

  /**
   * One pinch step: pan by the midpoint's movement, then zoom about it.
   * Symmetric in p1/p2 (midpoint and distance), so callers need not keep the
   * two fingers in a stable order.
   * @param {{x:number, y:number}} p1 - Finger position in client coordinates
   * @param {{x:number, y:number}} p2 - Finger position in client coordinates
   * @private
   */
  _updatePinch(p1, p2) {
    const rect = this.scroller.getViewportElement().getBoundingClientRect();
    const midX = (p1.x + p2.x) / 2;
    const midY = (p1.y + p2.y) / 2;
    const fixedPoint = { x: midX - rect.left, y: midY - rect.top };

    const currentDistance = Math.hypot(p1.x - p2.x, p1.y - p2.y);
    const scale = currentDistance / this.lastTouchDistance;
    const newZoom = Math.max(this.minZoom, Math.min(this.maxZoom, this.initialPinchZoom * scale));

    // Pan first, by how far the midpoint has moved since the last frame, so
    // the content under the previous midpoint lands under the new one; then
    // zoom about the new midpoint, which keeps it there. setZoom's
    // fixedPoint alone only anchors a point through the scale change — it
    // does not follow the fingers sliding across the screen.
    this._panBy(midX, midY);

    // Unconditionally, even when the zoom is unchanged (pure two-finger pan,
    // or clamped at min/max zoom): during a pinch _onScroll skips rendering,
    // so setZoom is the only thing that moves the canvas to the panned
    // scroll position.
    this.setZoom(newZoom, { immediate: false, fixedPoint });
  }

  /**
   * Drive an active pinch from touch events where the browser provides them.
   *
   * Browsers (observed: Firefox on Windows, Chrome and Firefox on Android —
   * the Android WebView is fine) keep reporting both fingers in touchmove but
   * stop dispatching pointermove for the second finger shortly into the
   * gesture. The pointer-tracked position of that finger then freezes, the
   * computed finger distance grows as the other finger moves, and a two-finger
   * pan turns into a zoom. Touch positions stay correct, so once one arrives
   * mid-pinch it becomes the sole source for the rest of the gesture.
   * @param {TouchEvent} e
   * @private
   */
  _onTouchMoveNav(e) {
    if (!this._isZooming || this.activePointers.size !== 2) return;
    // touches also lists a stylus (Chromium) and fingers outside the viewport,
    // so it is only trusted while it is exactly the two pinch fingers; anything
    // else hands the pinch back to pointer tracking rather than freezing it.
    if (e.touches.length !== 2) {
      this._pinchFromTouch = false;
      return;
    }
    if (this.inputHandler?.isDrawing) return;

    this._pinchFromTouch = true;
    const [t1, t2] = e.touches;
    this._updatePinch({ x: t1.clientX, y: t1.clientY }, { x: t2.clientX, y: t2.clientY });
  }

  /**
   * When a touch-driven pinch drops to one finger, re-seed the remaining
   * finger's position from the touch list: its pointer-tracked position may
   * be the stale one, and single-finger pan would otherwise jump by the gap.
   * Runs after _onPointerUpNav (pointer events precede touch events), so it
   * overrides the anchor that handler seeded from activePointers.
   * @param {TouchEvent} e
   * @private
   */
  _onTouchEndNav(e) {
    if (!this._pinchFromTouch) return;
    if (e.touches.length === 0 || this.activePointers.size === 0) {
      this._pinchFromTouch = false;
      return;
    }
    if (e.touches.length !== 1 || this.activePointers.size !== 1) return;

    const { clientX: x, clientY: y } = e.touches[0];
    const [pointerId] = this.activePointers.keys();
    this.activePointers.set(pointerId, { x, y });
    this.lastTouchX = x;
    this.lastTouchY = y;
    this._pinchFromTouch = false;
  }

  /**
   * Pan the viewport to a new raw pointer position, tracking velocity for the
   * momentum scroll that kicks in on release (_onPointerUpNav). Shared by the
   * single-finger pan and the two-finger pinch's pan component. Only a
   * single-finger release flings: when one finger of a pinch lifts,
   * _onPointerUpNav resets the velocity and hands over to a plain pan with the
   * remaining finger, so two-finger motion itself never carries into momentum.
   * @param {number} x - Current clientX (or two-finger midpoint X)
   * @param {number} y - Current clientY (or two-finger midpoint Y)
   * @private
   */
  _panBy(x, y) {
    const now = Date.now();
    const dt = now - this.lastMoveTime;

    const dx = x - this.lastTouchX;
    const dy = y - this.lastTouchY;

    // Calculate velocity (pixels per ms) with low-pass filter
    if (dt > 0) {
      const vx = dx / dt;
      const vy = dy / dt;
      this.velocityX = this.velocityX * 0.2 + vx * 0.8;
      this.velocityY = this.velocityY * 0.2 + vy * 0.8;
    }

    this.lastTouchX = x;
    this.lastTouchY = y;
    this.lastMoveTime = now;

    this.scroller.scrollBy(-dx, -dy);
  }

  /**
   * Handle pointer up/cancel/leave for navigation
   * @private
   */
  _onPointerUpNav(e) {
    this._clearLongPress();

    if (this.mode === "insert-space" && !this.insertSpaceState) {
      this.renderer.clearOverlay();
    }

    if (this.mediaDragState) {
      const state = this.mediaDragState;
      const item = state.item;

      // Check if transform actually changed anything
      const hasChanged =
        item.x !== state.initialX ||
        item.y !== state.initialY ||
        item.width !== state.initialWidth ||
        item.height !== state.initialHeight ||
        (item.rotation || 0) !== state.initialRotation;

      if (hasChanged) {
        // Record undo command with initial and final states
        this.historyManager?.push(
          new TransformMediaCommand(
            item.id,
            {
              x: state.initialX,
              y: state.initialY,
              width: state.initialWidth,
              height: state.initialHeight,
              rotation: state.initialRotation,
            },
            {
              x: item.x,
              y: item.y,
              width: item.width,
              height: item.height,
              rotation: item.rotation || 0,
            },
          ),
        );
      }

      this.mediaDragState = null;
      this._saveMediaChanges();
    }

    // Clean up text-mode touch pan state
    const wasTextModePan = this._textModePanState?.pointerId === e.pointerId;
    const didCapture = wasTextModePan && this._textModePanState.captured;
    if (wasTextModePan) {
      this._textModePanState = null;
    }

    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.delete(e.pointerId);
      try {
        e.target.releasePointerCapture(e.pointerId);
      } catch (_err) {
        // Ignore capture errors
      }

      // Reset gesture states
      if (this.activePointers.size < 2) {
        if (this._isZooming) {
          this._isZooming = false;
          if (this.renderer) {
            // Drop any scroll frame queued from before/during the pinch: it
            // carries a position captured under the old zoom and would render
            // the view at a stale offset after the settle below.
            if (this._scrollRafId) {
              cancelAnimationFrame(this._scrollRafId);
              this._scrollRafId = null;
            }
            this._pendingScroll = null;
            // Settle at the scroller's authoritative position rather than a
            // re-derived one, so the final frame matches where the fingers left
            // the content.
            this.setZoom(this.zoomScale, { immediate: true });
          }
        }
        this.lastTouchDistance = null;
        this.initialPinchZoom = null;
      }

      if (this.activePointers.size === 0) {
        // Check for momentum if release was recent (skip if tap in text mode)
        const now = Date.now();
        if (now - this.lastMoveTime < 100 && (!wasTextModePan || didCapture)) {
          this._startMomentumScroll();
        }

        this.lastTouchX = null;
        this.lastTouchY = null;
      } else if (this.activePointers.size === 1) {
        // Switch back to pan mode with remaining finger
        const point = this.activePointers.values().next().value;
        this.lastTouchX = point.x;
        this.lastTouchY = point.y;
        this.lastMoveTime = Date.now();
        this.velocityX = 0;
        this.velocityY = 0;
      }
    }
  }

  /**
   * Window-level backstop for pointerup/pointercancel. iOS Safari can drop
   * these events on the original target (e.g. during a system edge gesture
   * or a fast multi-finger release), which would otherwise leave a stale
   * entry in activePointers forever and silently break pan/pinch for the
   * rest of the session. _onPointerUpNav is idempotent (guarded by
   * activePointers.has), so calling it again here for the same pointer is
   * harmless.
   * @private
   */
  _onWindowPointerEnd(e) {
    if (!this.activePointers.has(e.pointerId)) return;
    this._onPointerUpNav(e);
  }

  /**
   * If the page is backgrounded mid-touch (app switch, incoming call, etc.),
   * iOS Safari may never deliver pointerup/pointercancel at all. Clear all
   * gesture state so a stale pointer can't wedge pan/zoom after returning.
   * @private
   */
  _onVisibilityChange() {
    // The live check stops while hidden and looks again soon after coming back
    this.liveRefresh?.wake();
    if (document.visibilityState !== "hidden") return;

    // Stop and save a recording rather than let it run on in the background.
    // Android silences the microphone for a process that is not in the
    // foreground (API 28+), so a recording that continues here would keep
    // running and contain silence from this moment on — the app deliberately
    // has no microphone foreground service (see AudioRecorderPlugin.kt). Ending
    // it cleanly, with the audio so far kept, is the honest outcome.
    //
    // Android only. On Windows the page also turns hidden when the window is
    // minimized or fully covered (e.g. by slides during a lecture), while WASAPI
    // capture carries on unaffected — stopping there would end a recording the
    // user is still making.
    //
    // Before the pointer-state early return below: that one is about gestures,
    // and a hidden page with no active pointers still needs the recording
    // stopped.
    if (_isAndroid() && this.recordingManager?.isRecording()) {
      this.recordingManager.stopRecordingForBackground();
    }

    if (this.activePointers.size === 0) return;

    this.activePointers.clear();
    this._isZooming = false;
    this.lastTouchDistance = null;
    this.initialPinchZoom = null;
    this.lastTouchX = null;
    this.lastTouchY = null;
    this.velocityX = 0;
    this.velocityY = 0;
    if (this.momentumReqId) {
      cancelAnimationFrame(this.momentumReqId);
      this.momentumReqId = null;
    }
  }

  /**
   * Start momentum scrolling animation
   * @private
   */
  _startMomentumScroll() {
    const friction = 0.95; // Increased from 0.75 for natural, longer glide
    const stopThreshold = 0.05; // Lower threshold for smoother stop
    let lastTime = performance.now();

    const animate = (time) => {
      const dt = time - lastTime;
      lastTime = time;

      if (dt > 0) {
        const dx = this.velocityX * dt;
        const dy = this.velocityY * dt;

        this.scroller.scrollBy(-dx, -dy);

        // Apply friction adjusted for time delta (normalize to ~60fps)
        const timeFactor = dt / 16.67;
        const currentFriction = friction ** timeFactor;
        this.velocityX *= currentFriction;
        this.velocityY *= currentFriction;
      }

      if (Math.abs(this.velocityX) > stopThreshold || Math.abs(this.velocityY) > stopThreshold) {
        this.momentumReqId = requestAnimationFrame(animate);
      } else {
        this.momentumReqId = null;
      }
    };

    this.momentumReqId = requestAnimationFrame(animate);
  }

  /**
   * Calculate distance between first two active pointers
   * @private
   */
  _getPointersDistance() {
    if (this.activePointers.size < 2) return 0;
    // Use iterator directly to avoid Array.from allocation
    const iter = this.activePointers.values();
    const p1 = iter.next().value;
    const p2 = iter.next().value;
    const dx = p1.x - p2.x;
    const dy = p1.y - p2.y;
    return Math.sqrt(dx * dx + dy * dy);
  }

  /**
   * Set zoom level
   * @param {number} scale - Zoom scale (1.0 = 100%)
   * @param {Object} options
   * @param {boolean} options.immediate - Render immediately vs debounced
   */
  setZoom(scale, options = {}) {
    this.zoomScale = scale;

    if (this.scroller) {
      this.scroller.setZoom(scale, options.fixedPoint);
    }

    if (this.renderer) {
      if (this._pendingMediaUpdate) {
        this.renderer.forceRedraw();
        this._pendingMediaUpdate = false;
      }

      const scrollTop = this.scroller?.getScrollTop() || 0;
      const scrollLeft = this.scroller?.getScrollLeft() || 0;
      // Supply the live viewport height so an immediate (settle) zoom can
      // resize the buffer: zooming out grows the content area covered by the
      // viewport, and without this the buffer stays sized for the old zoom and
      // leaves unpainted bands until the next leapfrog.
      const viewportHeight = this.scroller?.getViewportSize().height;
      this.renderer.setZoom(scale, {
        viewportHeight,
        ...options,
        scrollTop,
        scrollLeft,
      });
    }

    // Update PDF text layers and text editor after zoom
    this._updatePdfTextLayers();
    this._updateTextEditorLayer();
    this._updatePdfControlsPosition();
    this._updateTaskCheckboxes();
  }

  /**
   * Get current viewport info
   * @returns {Object}
   */
  getViewport() {
    if (!this.scroller) return null;
    return {
      ...this.scroller.getViewportBounds(),
      zoom: this.zoomScale,
    };
  }

  /**
   * Delete pages (pdf_pages_design.md D4, §5.3): an empty page is removed, a page
   * with anything on it becomes a blank page of its size. No confirmation: it
   * is one undo step and destroys nothing; a short message says what happened
   * (§4.4).
   * @param {string[]} ids
   */
  async deletePages(ids) {
    return runPageOperation(this, async () => {
      const result = await deletePages(this, ids, { loadPage: loadPdfPage });
      showPageNotice(this._pageNoticeContainer(), deleteResultMessage(result));
      return result;
    });
  }

  /** "Delete PDF": every page deleted through the same path (D4). */
  async deletePdf() {
    if (this.readOnly) return undefined;
    const ids = currentPages(this).map((p) => p.id);
    if (ids.length === 0) return undefined;
    return this.deletePages(ids);
  }

  /**
   * Insert a blank page (DESIGN §6) at a target ("start", "end" or {after: id}),
   * in a format ({size, orientation}); only in a note that has pages.
   */
  async insertBlankPage(target, format) {
    if (currentPages(this).length === 0) return undefined;
    return runPageOperation(this, () =>
      insertPages(this, [blankPageItem(format, this.maxContentWidth || 1200)], target),
    );
  }

  /**
   * The note's page format for its virtual pages (pdf_pages_design.md §8): its
   * `pageFormat` while it has no pages of its own, else undefined (A4).
   * @private
   */
  _virtualPageFormat() {
    if (this.pagesInOrder().length > 0) return undefined;
    return this.noteData?.pageFormat ?? undefined;
  }

  /** Where the page notice shows: in the Pages dialog while it covers the canvas. @private */
  _pageNoticeContainer() {
    const dialog = pagesDialogElement();
    if (dialog) return dialog;
    return this.containerElement?.querySelector(".note-canvas__scroller-container") ?? null;
  }

  /**
   * Undo, through the page-operation rules when the step is a page operation
   * (D13: synced around it, refused offline; refused, it stays on the stack).
   */
  async undo() {
    return this._historyStep("undo");
  }

  async redo() {
    return this._historyStep("redo");
  }

  /** @private */
  async _historyStep(which) {
    const history = this.historyManager;
    if (!history) return false;
    // Typing not yet recorded is the latest step: on the stack before choosing
    // what to undo (and never pushed from inside the undo itself)
    this.textEditorLayer?.flushHistory?.();
    const stackOf = () => (which === "undo" ? history.undoStack : history.redoStack);
    const next = stackOf()?.at(-1);
    if (!(next instanceof PageLayoutCommand)) return history[which]();
    this.textEditorLayer?.commitEditing?.();
    // The sync before it may have cleared the history (a change taken in), or
    // typing may have become a step meanwhile: then this step is not the one asked for
    const done = await runPageOperation(this, () =>
      stackOf()?.at(-1) === next ? history[which]() : false,
    );
    if (!done && next.refusal === "content") {
      await showAlertDialog(t("canvas.pages.refusedTitle"), t("canvas.pages.undoHasContent"));
    }
    return Boolean(done);
  }

  /**
   * Run handwriting recognition on demand and report the outcome.
   *
   * Recognition normally runs debounced in the background, which is invisible
   * while a backend is being evaluated. This gives a deliberate trigger with
   * visible progress and a result — the loop needed to measure a model against
   * real notes (PLAN Phase 3).
   *
   * @private
   */
  async _recognizeNow() {
    // Consent first, because the availability check below includes it.
    //
    // selectBackend() treats a backend the user has not consented to exactly as
    // an unconfigured one — deliberately, so nothing is uploaded before the
    // question is asked. But that makes "not consented yet" and "nothing is set
    // up" indistinguishable here, and under central administration (Nextcloud)
    // there is no settings screen on which consent could already have been
    // given: the whole configuration is the administrator's. Recognition then
    // reported "no recognition service configured" for an instance that was
    // fully configured.
    //
    // Asked rather than waived: an administrator choosing the destination does
    // not make it the user's choice to send their handwriting there, and this
    // is the moment the user is deciding to send it. Off Nextcloud, and in BYO
    // mode, consent has normally been granted at the provider settings already,
    // so destinationHost/hasConsent short-circuit and nothing is shown.
    const { getRecognitionConfig, isRecognitionReady } = await import(
      "../../modules/recognition/recognitionSettings.js"
    );
    const pendingConfig = await getRecognitionConfig();
    if (isRecognitionReady(pendingConfig)) {
      const { destinationHost, grantConsent, hasConsent } = await import(
        "../../modules/recognition/consent.js"
      );
      const consentHost = destinationHost(pendingConfig);
      if (consentHost && !(await hasConsent(pendingConfig))) {
        const agreed = await showConfirmDialog(
          t("settings.aiProvider.consentTitle", { host: consentHost }),
          t("settings.aiProvider.consentBody", { host: consentHost }),
          t("settings.aiProvider.consentConfirm"),
          "btn-primary",
        );
        if (!agreed) return;
        await grantConsent(pendingConfig);
      }
    }

    const { isRecognitionAvailable } = await import(
      "../../modules/recognition/recognitionService.js"
    );
    if (!(await isRecognitionAvailable())) {
      await showAlertDialog(
        t("canvas.recognition.progressTitle"),
        t("canvas.recognition.noBackend"),
      );
      return;
    }

    // Flush pending strokes first: recognition reads what is in memory, and an
    // unsaved stroke would otherwise be missing from the image sent for
    // transcription.
    await this.flushPendingSaves();

    const strokes = (this.noteData.strokes || []).filter((s) => !s._deleted && !s.isDeleted);
    if (strokes.length === 0) {
      await showAlertDialog(t("canvas.recognition.progressTitle"), t("canvas.recognition.empty"));
      return;
    }

    const { enqueue, cancel } = await import("../../modules/recognition/recognitionQueue.js");
    // The configuration read for the consent check above. Reused rather than
    // re-read: it is the same values, and on Nextcloud a second read is a second
    // round trip whenever the cache was just invalidated.
    //
    // Recorded on the job so a resume after a restart can refuse to continue
    // into a different provider than the one the bands were transcribed with.
    const cfg = pendingConfig;

    // Confirm before spending anything. This runs after the availability and
    // empty-note checks so the dialog never offers to start a run that would
    // immediately fail, and before enqueue so cancelling costs nothing.
    //
    // The page count comes from the rasterizer's own planner rather than being
    // estimated here, so the figure shown is the figure billed.
    //
    // Quota is read here rather than earlier: it is only worth a round trip
    // once the user is actually about to send pages, and getQuota() resolves
    // to null off Nextcloud or when the server reports nothing, so this stays
    // a no-op everywhere quota does not apply.
    const { countBands } = await import("../../modules/recognition/pageRasterizer.js");
    const { getQuota } = await import("../../modules/recognition/aiProvider.js");
    const chosen = await showRecognitionOptionsDialog({
      pageCount: countBands(strokes, {
        maxImageEdge: cfg.maxImageEdge,
        pageFormat: this._virtualPageFormat(),
      }),
      model: cfg.model,
      quota: await getQuota(),
    });
    if (!chosen) return;

    const job = enqueue(this.noteId, strokes, {
      title: this.noteData.title || "",
      pageFormat: this._virtualPageFormat(),
      backend: cfg.provider,
      model: cfg.model,
      punctuation: chosen.punctuation,
      breaks: chosen.breaks,
    });

    // The queue absorbed this request into a run already under way. Say so and
    // stop, rather than opening a progress dialog for work this click did not
    // start: that dialog would report "waiting" for a job that is in fact
    // transcribing, and its Cancel button would abort the original run — so the
    // second click could kill the first recognition.
    if (job.duplicate) {
      await showAlertDialog(
        t("canvas.recognition.progressTitle"),
        t("canvas.recognition.alreadyRunning"),
      );
      return;
    }

    const startedAt = Date.now();
    let lastPhase = "";
    let current = 0;
    let total = 0;
    let wordCount = 0;
    let finished = false;
    let cleanup = () => {};

    // The dialog is a *view* of a job that runs regardless of it. Closing it
    // leaves the work running — the footer keeps showing progress — which is the
    // whole reason recognition moved to a queue: a 2-minute transcription must
    // not pin the user to a modal.
    const progress = showProgressDialog(t("canvas.recognition.progressTitle"), {
      onCancel: () => cancel(job.id),
      cancelLabel: t("canvas.recognition.cancel"),
      dismissLabel: t("canvas.recognition.runInBackground"),
      note: t("canvas.recognition.backgroundNote"),
      // Detach from the job without touching it. The listeners must go, or a
      // dismissed dialog would still pop an alert when the job finishes.
      onDismiss: () => {
        finished = true;
        cleanup();
      },
    });

    const render = () => {
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      progress.update(
        current,
        total,
        lastPhase === "transcribe"
          ? t("canvas.recognition.transcribing", { current, total, seconds, words: wordCount })
          : `${lastPhase} ${current}/${total}`,
      );
    };

    // Elapsed seconds during transcription: a page can take minutes on a local
    // model, so a label that never changes reads as a hang.
    const ticker = setInterval(() => {
      if (lastPhase === "transcribe" && !finished) render();
    }, 1000);

    const onProgress = (e) => {
      if (e.detail?.jobId !== job.id) return;
      lastPhase = e.detail.phase;
      current = e.detail.current;
      total = e.detail.total;
      if (typeof e.detail.words === "number") wordCount = e.detail.words;
      render();
    };

    const onState = async (e) => {
      if (e.detail?.jobId !== job.id) return;
      const { state, queuePosition, error } = e.detail;

      // Waiting behind another note. This job has made no progress of its own,
      // so a bar at 0% would be indistinguishable from a stall — say why.
      if (state === "queued") {
        progress.indeterminate(
          queuePosition > 0
            ? t("canvas.recognition.queuedBehind", { count: queuePosition })
            : t("canvas.recognition.queuedNext"),
        );
        return;
      }
      if (state === "running") return;

      finished = true;
      cleanup();
      progress.close();

      if (state === "cancelled") {
        await showAlertDialog(
          t("canvas.recognition.progressTitle"),
          t("canvas.recognition.cancelled"),
        );
        return;
      }
      if (state === "failed") {
        await showAlertDialog(
          t("canvas.recognition.failed"),
          error === "stale" ? t("canvas.recognition.staleStrokes") : error || "",
        );
        return;
      }

      const stored = (await getNote(this.noteId))?.recognition;
      // Counted rather than measured by array length: the array also holds the
      // line breaks that give the text its shape, which are not words.
      const { countWords } = await import("../../modules/recognition/breaks.js");
      const count = countWords(stored?.words);
      await showAlertDialog(
        t("canvas.recognition.progressTitle"),
        count > 0 ? t("canvas.recognition.done", { count }) : t("canvas.recognition.empty"),
      );
    };

    cleanup = () => {
      clearInterval(ticker);
      window.removeEventListener("recognition-job-progress", onProgress);
      window.removeEventListener("recognition-job-state", onState);
    };

    window.addEventListener("recognition-job-progress", onProgress);
    window.addEventListener("recognition-job-state", onState);

    progress.indeterminate(t("canvas.recognition.queuedNext"));
  }

  /**
   * Export the note to a PDF file and trigger a browser download.
   * @private
   */
  async _exportPdf() {
    const progress = showProgressDialog(t("canvas.pdf.exportProgressTitle"));
    try {
      const mediaItems = this.mediaManager.getItems();
      const bytes = await exportNoteToPdf(this.noteData, mediaItems, (current, total) => {
        progress.update(current, total, t("canvas.pdf.exportProgressPage", { current, total }));
      });
      progress.close();
      const filename = `${this.noteData.title || "note"}.pdf`;
      await downloadPdfBytes(bytes, filename);
    } catch (err) {
      progress.close();
      console.error("[NoteCanvas] PDF export failed:", err);
      await showAlertDialog(t("canvas.pdf.exportError"), err.message);
    }
  }

  /**
   * Write any unsaved strokes/text without tearing the canvas down.
   *
   * Used when the page is being hidden (tab closed, app backgrounded), where
   * destroy() never runs. The note stays usable if the user comes back, so this
   * deliberately does not clean anything up — it only starts the writes.
   *
   * @returns {Promise<void>} Settles once the writes land, for callers that can
   *   wait. The visibilitychange path cannot, but tests and future callers can.
   */
  flushPendingSaves() {
    const pending = [];
    if (this.textEditorLayer) {
      this._pendingTextSave = null;
      this.textEditorLayer.forceSave();
      if (this._pendingTextSave) pending.push(this._pendingTextSave);
    }
    const strokeSave = this.strokeManager?.forceSave();
    if (strokeSave) pending.push(strokeSave);
    return Promise.all(pending).then(() => undefined);
  }

  /**
   * Clean up all resources
   */
  destroy() {
    // Page dialogs and the page menu belong to this note: closed with it (a
    // dialog's promise resolves as cancelled, so nothing waits on it)
    closePageDialog();
    closePageMenu();
    stopPageButton(this);
    this._pdfControlsEl = null;

    // Step 1: Force-flush any pending content to the worker immediately.
    // Text content must be flushed before recognition (which reads DB content) so
    // the DB reflects the latest hasContent flag. Strokes must be flushed too.
    this._pendingTextSave = null;
    if (this.textEditorLayer) {
      this.textEditorLayer.forceSave();
    }
    const pendingTextSave = this._pendingTextSave || null;
    // Nothing more is looked for or reconciled into a note that is closing
    this.liveRefresh?.stop();
    this.liveRefresh = null;
    this.liveText?.close();
    this._textWorker?.removeEventListener("message", this._onWorkerMessage);
    this._textWorker = null;
    for (const resolve of this._contentRequests.values()) resolve(null);
    this._contentRequests.clear();
    let pendingStrokeSave = null;
    if (this.strokeManager) {
      pendingStrokeSave = this.strokeManager.forceSave() || null;
    }

    // Step 2: Trigger handwriting recognition if strokes changed.
    // Awaited (via the returned promise) before sync starts.
    //
    // Gated on strokesChanged so closing an untouched note costs nothing. A
    // manual run (_recognizeNow) has already written its result and marked the
    // note unsynced, so skipping here does not lose it — but it does mean a
    // manual run must persist on its own rather than relying on close.
    //
    // Marked automatic: closing a note is not a request to spend money or to
    // wait. An AI backend no-ops here (recognitionService.selectBackend) so
    // navigation and the sync that follows it are never stalled on a call that
    // can take minutes; the note keeps hasRecognition false and stays available
    // for a deliberate run from the toolbar.
    let pendingRecognition = null;
    if (this.strokesChanged && this.noteId && this.noteData?.strokes) {
      const activeStrokes = this.noteData.strokes.filter((s) => !s._deleted && !s.isDeleted);
      if (activeStrokes.length > 0) {
        pendingRecognition = forceRecognition(this.noteId, activeStrokes, {
          automatic: true,
        }).catch((e) => console.error("[NoteCanvas] Recognition failed:", e));
      }
    }

    // Cancel pending task render
    if (this._renderTasksTimeout) {
      clearTimeout(this._renderTasksTimeout);
    }

    // Cancel pending scroll RAF
    if (this._scrollRafId) {
      cancelAnimationFrame(this._scrollRafId);
      this._scrollRafId = null;
    }
    this._pendingScroll = null;

    // Leave fullscreen when the editor closes — it is an editor-only mode, and
    // overview has no control to get back out of it.
    if (this._unsubscribeFullscreen) {
      this._unsubscribeFullscreen();
      this._unsubscribeFullscreen = null;
    }
    this._fullscreenExitBtn = null;
    exitFullscreen();

    // Remove event listeners
    window.removeEventListener("themechange", this._onThemeChange);
    window.removeEventListener("datachange", this._onDataChange);
    window.removeEventListener(SHARE_ENDED_EVENT, this._onShareEnded);
    window.removeEventListener(SHARE_ACCESS_REDUCED_EVENT, this._onAccessReduced);
    window.removeEventListener("recognition-job-complete", this._onRecognitionJobComplete);
    window.removeEventListener("keydown", this._onKeyDown);
    window.removeEventListener("pointerup", this._onWindowPointerEnd, true);
    window.removeEventListener("pointercancel", this._onWindowPointerEnd, true);
    document.removeEventListener("visibilitychange", this._onVisibilityChange);
    window.removeEventListener("keydown", this._onUserInput, true);
    window.removeEventListener("input", this._onUserInput, true);
    window.removeEventListener("online", this._onConnectivityChange);
    window.removeEventListener("offline", this._onConnectivityChange);
    window.removeEventListener(SHARING_PREF_EVENT, this._onSharingPreference);

    if (this.scroller) {
      const viewport = this.scroller.getViewportElement();
      if (viewport) {
        viewport.removeEventListener("pointerdown", this._onUserInput, true);
        viewport.removeEventListener("pointerup", this._onUserInput, true);
        viewport.removeEventListener("pointermove", this._onPenHover, true);
        viewport.removeEventListener("wheel", this._onWheel);
        viewport.removeEventListener("pointerdown", this._onPointerDownNav);
        viewport.removeEventListener("pointermove", this._onPointerMoveNav);
        viewport.removeEventListener("pointerup", this._onPointerUpNav);
        viewport.removeEventListener("pointercancel", this._onPointerUpNav);
        viewport.removeEventListener("pointerleave", this._onPointerUpNav);
        viewport.removeEventListener("touchmove", this._onTouchMoveNav);
        viewport.removeEventListener("touchend", this._onTouchEndNav);
        viewport.removeEventListener("touchcancel", this._onTouchEndNav);
      }
    }

    // Destroy modules (strokeManager last — it owns the worker CLOSE)
    if (this.renderer) {
      this.renderer.destroy();
      this.renderer = null;
    }

    if (this.scroller) {
      this.scroller.destroy();
      this.scroller = null;
    }

    if (this.spatialIndex) {
      this.spatialIndex.clear();
      this.spatialIndex = null;
    }

    if (this.mediaManager) {
      this.mediaManager.destroy();
      this.mediaManager = null;
    }

    if (this.mediaOverlay) {
      this.mediaOverlay.destroy();
      this.mediaOverlay = null;
    }

    if (this.selectionOverlay) {
      this.selectionOverlay.destroy();
      this.selectionOverlay = null;
    }

    if (this.taskCheckboxLayer) {
      this.taskCheckboxLayer.destroy();
      this.taskCheckboxLayer = null;
    }

    if (this.historyManager) {
      // Nothing can be undone any more: files only the history needed can go (D12)
      this.strokeManager?.deleteUnusedFiles([...(this.historyManager.seenFileIds ?? [])]);
      this.historyManager.destroy();
      this.historyManager = null;
    }

    if (this.pdfTextLayerManager) {
      this.pdfTextLayerManager.destroy();
      this.pdfTextLayerManager = null;
    }

    if (this.textEditorLayer) {
      this.textEditorLayer.destroy();
      this.textEditorLayer = null;
    }

    if (this.inputHandler) {
      this.inputHandler.destroy();
      this.inputHandler = null;
    }

    if (this.toolbar) {
      this.toolbar.destroy();
      this.toolbar = null;
    }

    if (this.navigator) {
      this.navigator.destroy();
      this.navigator = null;
    }

    if (this.soundDialog) {
      this.soundDialog.destroy();
      this.soundDialog = null;
    }

    // Stops and saves a recording that is still running, rather than
    // discarding it. The promise joins `pending` below so the note's save and
    // sync see the new recording before close completes.
    let pendingRecordingSave = null;
    if (this.recordingManager) {
      pendingRecordingSave = this.recordingManager.destroy();
      this.recordingManager = null;
    }

    const cleanupStrokeManager = () => {
      if (this.strokeManager) {
        this.strokeManager.destroy(); // sends CLOSE to worker
        this.strokeManager = null;
      }
    };

    // Capture flags before clearing state
    const hadMediaChanges = this.mediaChanged;
    // Capture any in-flight media save so close waits for it (and its trailing
    // pass) to finish — otherwise a late WebDAV upload outlives destroy() and its
    // post-save redraw dereferences the now-null renderer.
    const pendingMediaSave = this._mediaSaveRunning;

    // Clear state
    this.noteId = null;
    this.noteData = null;
    this.isInitialized = false;

    // Clear debug reference
    if (window.__noteCanvas === this) {
      window.__noteCanvas = null;
    }

    // Return promise that resolves when all async work (recognition) completes.
    // Resolves with { mediaChanged } so callers can decide whether to force a sync even
    // when the note's synced flag appears clean (the Web Worker may not have processed
    // SAVE_MEDIA yet when syncOnNoteClose reads the index store).
    cleanupStrokeManager();

    // Wait for recognition, stroke save, and any in-progress PDF import
    const pending = [Promise.resolve()];
    if (pendingRecognition) pending.push(pendingRecognition);
    if (pendingRecordingSave) pending.push(pendingRecordingSave.catch(() => {}));
    if (pendingStrokeSave) pending.push(pendingStrokeSave);
    if (pendingTextSave) pending.push(pendingTextSave);
    if (this._pendingPdfImport) pending.push(this._pendingPdfImport);
    if (pendingMediaSave) pending.push(pendingMediaSave);
    // In-flight image inserts, plus the save each one performs on completion.
    // An insert still encoding when the note closes has no entry in
    // _mediaSaveRunning yet, so waiting on that alone would let the image be
    // lost. Each insert finishes its own _saveMediaChanges() before resolving,
    // and that save now uses captured ids (see _runMediaSave), so it completes
    // correctly even though destroy() has already nulled this.noteId.
    for (const insert of this._pendingImageInserts) {
      pending.push(insert.catch(() => {}));
    }
    return Promise.all(pending).then(() => ({ mediaChanged: hadMediaChanges }));
  }
}
