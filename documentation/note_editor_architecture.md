# Note editor architecture

Internals of `src/components/NoteCanvas/`: input, rendering, undo, media, text and
the handoff to storage. The wider app: [architecture_design.md](architecture_design.md);
sync: [sync_architecture.md](sync_architecture.md).

---

## Composition

- `index.js` wires window events (`rendernotebook`, `navigate`, `datachange`) to
  one module-level `NoteCanvas` and re-exports `NoteCanvas`, `CanvasRenderer`,
  `SpatialIndex`, `VirtualScroller`.
- `NoteCanvas.js` (~4900 lines) is the orchestrator class, one per open note:
  `new NoteCanvas(container)`, then `await load(noteId, options)`, which builds
  the DOM and the modules in this order:

```mermaid
flowchart LR
    VS["VirtualScroller"] --> SI["SpatialIndex"]
    SI --> Layers["MediaManager, MediaOverlay,<br/>SelectionOverlay, TaskCheckboxLayer,<br/>PdfTextLayerManager, CanvasRenderer"]
    Layers --> SM["StrokeManager<br/>(owns StorageWorker)"]
    SM --> HM["HistoryManager"]
    HM --> TL["TextLayer"]
    TL --> IH["InputHandler"]
    IH --> TB["NoteToolbar"]
    TB --> Late["NoteNavigator,<br/>SoundDialog, RecordingManager"]
```

- No event bus: each module gets DOM elements and a callbacks object and calls
  back into `NoteCanvas`, which calls the modules' public methods. Plain ES
  classes, DOM by `document.createElement`. `jquerySetup.js` only puts `jQuery`
  on `window` for Trumbowyg.
- `TextLayer` callbacks: `onContentChange`, `onHeightChange`, `onTaskCreate`,
  `onTaskToggle`, `onImageInsert`, `getBackground`, `isTapCancelled`,
  `isCanvasBusy`. `NoteCanvas` keeps it as `textEditorLayer`.
- `NoteCanvas.js` exports selection-handle geometry (`getSelectionHandles()`,
  `getMediaHandles()`) to `CanvasRenderer`: a two-way import.
- PDF page operations live in `pdfPages/` ([pdf_pages_design.md](pdf_pages_design.md)).

---

## Input

**`InputHandler.js`**: a pointer adapter with no knowledge of strokes or tools.
It converts client to content coordinates (`contextProvider`: zoom, scroll,
rect, offset), reads `getCoalescedEvents()` so stylus samples are not dropped,
captures the pointer and prevents scrolling, and calls `onStrokeStart`,
`onStrokeMove(points[])`, `onStrokeEnd()`. `NoteCanvas._onStroke*` decide by
`mode` what a pointer session is (draw, erase, lasso, media drag, transform,
insert space).

**Finger stroke vs. pinch**: a finger stroke starts on touchdown, before a second
finger can be known.

- Live touch `pointerId`s are tracked in a capture-phase set (backed by
  window-level up/cancel, so a lost event cannot block drawing).
- A touch `pointerdown` while another touch is down never starts a stroke.
- When the second pointer arrives, `_onPointerDownNav` undoes the first finger's
  action without history (`cancelCurrentStroke()`, `_cancelEraser()`,
  `_cancelTransform()`, or drops insert space), then
  `inputHandler.cancelActiveStroke()` keeps capture for the pinch. Touch only: a
  pen stroke continues under a resting palm.

**Pinch = pan + zoom**: `_updatePinch()` pans by the midpoint's movement
(`_panBy`) and zooms about the new midpoint, calling `setZoom` on every move
(`_onScroll` skips rendering during a pinch). `VirtualScroller.scrollBy()` updates
its scroll position synchronously. Where the second finger's `pointermove` stops
mid-pinch (Firefox on Windows, Chrome and Firefox on Android), two-touch
`touchmove` takes over (`_pinchFromTouch`); `_onTouchEndNav` re-seeds the
remaining finger. The page-level zoom blocker (`pageZoomGuard.js`) skips the
canvas viewport (`touch-action: none`).

## Strokes

Built in `StrokeManager.startStroke()`, the format of
[architecture_design.md](architecture_design.md#drawing). `time` is `Date.now()`
per point, not `event.timeStamp`.

- **`StrokeManager.js`** owns `strokes` (shared with `noteData.strokes`) and
  `currentStroke`. `endStroke()` saves **once per stroke**: `SAVE_STROKES` with
  only the strokes storage has not confirmed, plus the key when unlocked
  (§10.4c of [notebook_sharing_design.md](notebook_sharing_design.md)). On the
  Nextcloud build `_save()` only marks dirty; the write happens at the pause
  (`forceSave()`) or on `destroy()`.
- **`strokeLineDetection.js`** (lasso → mark as task): a vertical density
  histogram (3 px bins, smoothed) over the selection, valleys as line separators,
  indentation flagged above 25 px. Not part of live input.

---

## Layers and rendering

Inside the `VirtualScroller`'s sticky viewport, bottom to top:

| # | Element | Holds |
|---|---|---|
| 1 | `.note-canvas__text-editor-layer` | `TextLayer`: boxes, main box frame, active box handles |
| 2 | `canvas.sliding-buffer-canvas` | strokes and media |
| 3 | `canvas.note-canvas__overlay` | eraser cursor, lasso trail, marker preview, live stroke tail, insert-space line |
| 4 | `.note-canvas__text-layers` | invisible PDF text layers |
| 5 | `.note-canvas__task-checkbox-layer` | checkboxes of stroke tasks |
| 6 | `MediaOverlay` / `SelectionOverlay` | floating "⋮" buttons and menus |

Two canvases; the rest is DOM.

**Sliding buffer** (`CanvasRenderer`): the canvas is 3 × viewport height.
Scrolling inside its safe zone only moves it by CSS transform; near the edge
`_repositionBuffer()` repaints the new window, querying `SpatialIndex` for what
intersects it.

- **Fast vs. quality**: during scroll no pressure-width variation; full quality
  150 ms after scroll or zoom settles (`_qualityRenderDebounce`, `zoomRenderDebounce`).
- **Live stroke**: `drawDirectStroke()` draws only the new quadratic segment since
  `lastDrawnPointIndex`. The straight tail to the newest sample is provisional and
  drawn on the overlay (`_liveTail`), committed only on the final call: on the
  buffer, the next curve would cut its corner and leave spikes (visible with sparse
  samples, e.g. Chrome on Android). `forceRedraw()` and `clearOverlay()` drop it.
- **Markers**: all sub-strokes of one highlighter gesture (`groupId`) are one
  flat-alpha path (`drawMarkersGrouped`), no alpha stacking.

**`SpatialIndex.js`**: Y buckets (≈ viewport height) → stroke indices, plus bounds
per stroke. `build()`, incremental `insert()`/`remove()` (undo), `query(top,
bottom)` for viewport culling (not hit testing), `getContentBounds()`.

**`VirtualScroller.js`**: a phantom div sized `content × zoom` gives native
scrollbars; canvases mount in the sticky viewport. Notifies `NoteCanvas` on scroll
and resize (`renderer.render(scrollTop, height, scrollLeft, activeStroke)`); owns
`setZoom(scale, fixedPoint)` and `getViewportBounds()`.

---

## Undo and redo

**`HistoryManager.js`**: command stacks, `push` clears redo and keeps 50 (evicted
commands get `cleanup()`), `undo`/`redo`, `clear()` (when a take-in invalidates
history), `onStateChange` for the toolbar. Disabled while drawing.

Commands are small classes with `redo(noteCanvas)`, `undo(noteCanvas)`,
`cleanup()`. Undo and redo are saves: they flip a changed flag, save and redraw.

| Command | Does |
|---|---|
| `DrawStrokeCommand` | soft-delete or restore one new stroke |
| `EraseStrokesCommand` | whole-stroke erasures of one gesture |
| `EraseStrokePartsCommand` | part erase (a stroke → its remaining pieces). Undo newest first: one gesture often re-splits its own pieces |
| `TransformStrokesCommand` | move, resize, rotate a lasso selection |
| `PasteStrokesCommand` | a batch of pasted strokes |
| `ShiftContentCommand` | insert space: strokes, media and text boxes below a line; records a shift |
| `InsertMediaCommand` | inserted images; undo soft-deletes via `deletedMedia` |
| `DeleteMediaCommand` | a deleted media item; undo restores the stored copy |
| `TransformMediaCommand` | move, resize, rotate one item (`hasChanges()` skips no-ops) |
| `ReorderMediaCommand` | z-order |
| `CropImageCommand` | crop to a new `fileId`, keeping the original |
| `MarkTaskCommand` | create or remove tasks; undo tombstones the id |
| `TextChangeCommand` | text before/after; box moves and resizes |
| `PageLayoutCommand` (`pdfPages/pageLayout.js`) | every PDF page operation: delete, insert blank, add from PDF, first import |

Commands report `referencedFileIds()`, so files the history can bring back are
kept while the note is open.

---

## Media

- **`MediaManager.js`**: `mediaItems` (images and PDF pages), image and blob-URL
  caches, blobs loaded lazily via `getFile()` (images only; PDF pages render through
  the PDF manager). `hitTest(x, y)` rotates the point into the item's frame.
  `removeItem` revokes blob URLs.
- **`MediaOverlay.js`**: "⋮" button and menu (Select, Crop, Send to front, Send to
  back, Delete), positioned at the rotated box's visual top-right corner. Moves and
  resizes run in `NoteCanvas` pointer handlers (`getMediaHandles()`), recorded as
  `TransformMediaCommand` on release.
- **`ImageCropper.js`**: modal `show(image, options) → Promise<Blob|null>`, simple
  or perspective crop (4 handles) with optional lighting normalization. Options
  `initialMode`, `normalizeLighting`, `cancelLabel` ("Retake" from the camera),
  `fallbackCorners`. Starts `detectDocumentCorners()` in the background and places
  the handles unless the user moved one. Warp: `warpPerspective()` in
  `imageUtils.js` (homography from `perspective-transform`, bilinear,
  premultiplied alpha), simple crop for a degenerate quad. Saved as a new file.
- **Transparency**: `hasTransparency()` keeps PNG for any transparent pixel (JPEG
  turned it black), JPEG 0.95 otherwise; transparent images skip JPEG size targeting.
- **Camera Document mode** (`imageUtils.js`): live `detectDocumentCorners()` at
  ~9 fps (110 ms, never overlapping), corners smoothed (EMA α = 0.65) and drawn
  over the letterboxed video (`syncOverlayToVideo()`). The shutter snapshots the
  frame and opens the cropper in perspective mode with the last quad as fallback
  and "normalize lighting" from the viewfinder's "Flatten lighting".
- **`documentDetector.js`** (no dependencies, works under Nextcloud's CSP):
  downsample to 280 px, several Otsu thresholds over luminance and a "paper
  whiteness" channel, then closing, connected components, convex hull and
  max-area quad, scored by edge gradient. Returns `{tl, tr, br, bl}` or `null`.
- **`PdfTextLayerManager.js`**: invisible pdf.js `TextLayer`s over visible PDF
  pages (± one viewport) for native text selection. Debounced per page (100 ms),
  serialized, text cache of 50 entries. Blank pages have none.

---

## Text

Design: [text_boxes_design.md](text_boxes_design.md).

- `note.content` is one HTML string: top-level nodes before the first box are the
  **implicit main box** (stored byte for byte as before); other boxes are
  `<div class="text-box" data-box-id data-x data-y data-w>` in content px.
- `src/modules/textBoxes.js` is the pure model: parse (normalizing what old clients
  leave: nested boxes unwrapped, trailing text joined, duplicate ids renamed,
  broken geometry placed below), serialize, wrap the main box, reading order,
  paste clean-up.
- **`TextLayer.js`**: positioned by `top`/`left` (so scroll-to-caret works) with
  `transform: scale(zoom)`. Owns the boxes (`TextBox.js`: element, geometry,
  stored HTML, static rendering) and **at most one** Trumbowyg, mounted
  synchronously on the active box (so a tap focuses within the gesture and Android
  opens the keyboard). Leaving destroys it and renders the stored string; mounting
  is no edit. Without an active box the toolbar shows a disabled copy.
- **Pointer routing**: mouse and pen activate on press (drag selects at once),
  touch on tap (`isTapCancelled`). A tap on empty page leaves the active box, else
  continues the box above (48 px zone), else creates one snapped to the
  background grid (`utils/backgroundGrid.js`). The main box's frame hugs its text
  (widest line + 48 px). Handles (move bar, right-edge resize, delete) are sized in
  screen px; a move or resize is one `TextChangeCommand`, and the main box's first
  one wraps it in place. A new box joins the content once it holds text.
- **Toolbar**: format, size, bold, italic, underline, strikethrough, colors, line
  height, indent, lists, mark as task, table, remove format. Custom plugins
  `indentCustom` (8 px `margin-left` steps instead of `execCommand('indent')`) and
  `markAsTask` (`TextTaskManager.toggleTaskOnSelection()`).
- **Debounces**: save 500 ms (`onContentChange` → `SAVE_CONTENT`), undo chunk
  300 ms (`TextChangeCommand`); `forceSave()` flushes both. `getContent()` reads the
  active box from its editor, others from their stored strings.
  `setContentSilently()` / `replaceContent()` update changed boxes by id; the caret
  is mapped within its box (`caretMapping.js`). Synced HTML goes through
  `sanitizeNoteHtml()`.
- Pasting an image places it at the caret (`insertImageFiles()`); `<img>` and box
  wrappers are removed from pasted HTML.
- Styles: `styles/textBoxes.css` (layout, shared with thumbnails `noteRenderer.js`
  and PDF export via `utils/textBoxesDom.js`); `TextLayer.css` (frames, handles,
  toolbar). Merge hints: `mergeHints.js`.

**Tasks**:

- **`TaskCheckboxLayer.js`**: stroke tasks; one checkbox and hit box per task,
  positioned from the live strokes' bounds on every `update()`
  (`utils/taskCheckboxes.js`, shared with thumbnail and export). `onToggle(taskId,
  checked)`, `onTaskClick(taskId)` re-selects the strokes.
- **`TextTaskManager.js`**: text tasks, `<span class="task-text" data-task-id>`
  with injected `.task-text-checkbox` (stripped before save), over all boxes.
  `toggleTaskOnSelection()` works per `<br>` line: expands lists into `<li>` blocks
  first, plans every change before touching the DOM (mutations skew ranges), and
  removes from all lines if all have a task, else adds where missing.
  `normalizeBareLines()` wraps bare inline text into `<div>`s first.

---

## Selection and clipboard

- **Lasso**: `_onStrokeStart` hits a handle (resize, rotate), the inside (move),
  outside (clear), or starts a lasso drawn on the overlay. On release the polygon is
  tested against `SpatialIndex` candidates; `renderer.setSelectedStrokes()` and
  `SelectionOverlay` show it.
- **`SelectionOverlay.js`**: "⋮" with Copy, Mark as task, Remove task, Delete (like
  `MediaOverlay`).
- **`SelectionFloatingBar.js`**: Cut/Copy/Paste above a text selection, on right
  click or 500 ms long press (10 px cancel). No selection → Paste only.
- **`ContextFloatingMenu.js`**: a small floating menu (`{label, icon, action}`),
  kept in the viewport, dismissed on outside press. Used for canvas long-press paste.
- **`AppClipboard.js`**: one item across notes, `{type: "strokes"|"text"|"image",
  data, bounds}`. Text also goes to the OS clipboard; strokes and images stay in
  the app. `canPasteInMode(mode)` gates pasting.

---

## Recording and sound

- **`RecordingManager.js`**: `recordings` and `deletedRecordings`, no UI. Native
  only (`__TAURI_INTERNALS__`), native errors mapped to `NotAllowedError` /
  `NotFoundError`. Saves through `strokeManager.saveRecordings()` →
  `SAVE_RECORDINGS`. `destroy()` stops and **saves**, awaited by
  `NoteCanvas.destroy()` (30 s bound). Failed saves: `recordingRecovery.js`.
- **`SoundDialog.js`**: trigger and dialog; one `<audio>` element survives closing,
  playback position per recording. "New recording" only on native (the Nextcloud
  app has import and playback only). While recording: level meter and a "Gain
  boost" slider (`setAggressiveness`, this recording only). A one-time notice after
  `stopRecordingForBackground()`.

Audio pipeline: [architecture_design.md](architecture_design.md#audio-recording).

## Navigator

**`NoteNavigator.js`**: a collapsible jump widget at the upper right. Subjects:
search matches, PDF pages (labelled by position, `pdfPageList.js`), PDF chapters,
highlighter strokes, tasks, each with `{y, label}` items. `setSubjects()` can
preselect one (a task deep link). Tap cycles the subject, arrows step with
wraparound, "3/12" readout. `onNavigate(y, subjectKey, item)` → `VirtualScroller.scrollTo()`.

---

## Storage handoff

One `StorageWorker.js` per open note, created by `StrokeManager` and **shared** by
`MediaManager` and `NoteCanvas` (`strokeManager.worker`), so all writes are
serialized. Messages are chained on a promise queue (no read-modify-write races).
Element saves merge with what is stored (`noteMerge`), inside the write transaction.

| Message | From | Notes |
|---|---|---|
| `SAVE_STROKES` | `StrokeManager._save()` per stroke, `forceSave()` | unconfirmed strokes only; answers `STROKES_SAVED` |
| `SAVE_MEDIA` | `StrokeManager.saveMedia()` via the coalescing `_saveMediaChanges()` | see below |
| `SAVE_PRESETS` | toolbar presets | does not bump `modified`/`version`/`synced` |
| `SAVE_TASKS` | `NoteCanvas._saveTasks()` | `tasks` and `deletedTasks` |
| `SAVE_CONTENT` | `_onTextContentChange()` after the 500 ms debounce | carries `expected`; answers `CONTENT_SAVED` (`saved`/`stale`/`failed`) |
| `SAVE_RECORDINGS` | `RecordingManager` `onSave` | works for audio-only notes without a content row |
| `READ_CONTENT` | LiveText reconcile | the stored text, in write order |
| `OPEN_FOR_EDITING` | note open with edit rights | lets last writes after a permission drop be kept as stranded |
| `TAKE_IN` | live take-in | merges the editor's view with storage; answers `TAKEN` with a delta |
| `MERGE_TEXT` | LiveText | three-way text merge off the main thread; answers `TEXT_MERGED` |
| `LIVE_SYNC`, `LIVE_SYNC_COMMIT` | `liveNoteSync.js` | plan and commit the open note's own sync |
| `CLOSE` | `StrokeManager.destroy()`, last | queued behind pending writes |

The worker reports write outcomes as `STORAGE_WRITE`; `StrokeManager` forwards
them to `storageHealth`, so a full disk reaches the user.

- **Media saves coalesce**: `_saveMediaChanges()` runs one save at a time; edits
  during it set `_mediaSaveDirty` for one trailing pass. Avoids concurrent PUTs of
  one file (423 Locked) and early media cleanup.
- **Encryption** at the worker boundary: each save carries the key when unlocked
  (`isAppUnlocked()`, `getEncryptionKey()`); the worker encrypts if the note's
  `index.encrypted` is set. Encrypted but no key (locked): the save is **dropped and
  logged**, never written in plaintext.
