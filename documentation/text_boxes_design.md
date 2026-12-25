# Text boxes: design

Status: released. Section numbers are stable (code comments cite them).

Goal: "any number of text boxes at different locations on the sheet". One flow
of text from the top cannot sit next to ink. Notes sync and merge as one HTML
string, and older clients stay in use (the Nextcloud app can lag for months).

## Decisions

| # | Decision |
|---|---|
| D1 | **All text lives in boxes**: one `TextBox` component, one toolbar. Unwrapped text at the top of a note is the **main box**, movable and resizable, wrapped into an ordinary box on its first move or resize. No migration (§2). |
| D2 | Boxes are `.text-box` wrappers **inside `note.content`** (`data-box-id`, `data-x`, `data-y`, `data-w`; height measured). No separate field (§3). |
| D3 | **One Trumbowyg instance, on the active box only**; other boxes are static HTML (§4.2). |
| D4 | **A tap on empty page creates a box** (mouse, pen, finger). A tap while a box is active only leaves it. A tap within 48 px below a box continues it (§5). |
| D5 | Positions snap to the background's lines or grid (24 px / 8 px on plain pages). New boxes are 400 px wide, shrinking to the room left, at least 200 px (§5). |
| D6 | A faint frame is always visible in the app, never in thumbnails or export (§4.3). |
| D7 | The **lasso never touches boxes**; boxes move by their handles (§5). |
| D8 | Boxes merge **by id**, the text inside by the block merge (§6). |
| D9 | Insert space moves boxes below the line like strokes and media (§7). |
| D10 | Boxes on PDF pages are supported; boxes anchored to a PDF page are not (§1). |
| D11 | Images pasted or dropped in text mode become page images (§10.2). |

Consequences:

- A tap below the text creates a box; it continues the main text only in the continue zone.
- Boxes follow recorded shifts (insert space and page operations made on other
  devices): `data-y0`, `data-at`, `data-seen`, `boxShifts.js`
  ([pdf_pages_design.md](pdf_pages_design.md) D11, §9 R9).
- Normalization of damaged or old-client HTML runs on every load (§3.1).

Rejected:

| Alternative | Why not |
|---|---|
| Migrate existing text into a box | rewrites every note on open: re-upload and a new merge base everywhere |
| Boxes beside flow text (two systems) | two editors, differing toolbar, tasks, search, undo |
| Separate `textBoxes` field | old clients drop it on merge; every `content` reader changes |
| One Trumbowyg per box | instances pile up, workarounds run N times, the toolbar swaps panes |
| One contenteditable with box islands | Backspace merges boxes, selection crosses them, weak with Android IMEs |
| Trumbowyg image tools, or blocking image paste | a weaker second set of image tools and base64 growth, or a capability gone |
| Two-step release, version gate, `formatVersion` bump | an extra cycle, or impossible (clients do not check it) |
| Position as inline style | Chromium copies inline style to the next paragraph on Enter |

## 1. Goal

- Any number of boxes per note, each at its own position; width adjustable,
  height follows the text.
- Every box is a full rich-text editor; the toolbar acts on the active box.
- Insert space moves boxes below the line.
- Same on Windows, Android and the Nextcloud app; syncs and merges like text.

**On PDF pages**: in text mode the PDF text layer ignores pointer input, so a tap
on a PDF creates a box (typing onto forms and handouts). Each page layer
re-enables pointer input for itself, so a text-mode rule in `NoteCanvas.css`
turns it off on the page layers too. Boxes on a PDF behave like strokes: content
coordinates, moved by insert space and page operations.

## 2. Main box without a migration

A note's existing text is its **main box**, movable and resizable from the start.
Until first moved or resized, it is stored unwrapped at the top of
`note.content`; then it is wrapped (§3.1). Notes are not rewritten on open, do not
become dirty, and untouched text stays aligned with its ink.

## 3. Data model

### 3.1 Boxes inside `note.content`

```html
<p>Main text (implicit main box).</p>
<div class="text-box" data-box-id="tb_k3x9…" data-x="640" data-y="312" data-w="400">
  <p>Text of the box.</p>
</div>
```

- **Implicit main box** = top-level nodes before the first `.text-box`. A note
  without boxes is byte for byte what old clients write. Implied geometry: origin,
  full width, padding `16px 20px 20px 46px` (`MAIN_PADDING`: 16 px, not 15, so text
  written by old clients, which had a 1 px block above it, stays aligned with its
  ink). Not rendered when empty.
- **Wrapping** on the first move or resize: a new id and geometry that keeps the
  text in place (`MAIN_BOX_GEOMETRY`: x 38, y 12, w 1150), then the drag applies.
  One `TextChangeCommand` covers both.
- **New text always goes into a box.** The implicit form exists only for text
  written by old clients.
- **Geometry** in content px (1200 wide), integers for `data-x`, `data-w`;
  `data-y` keeps three decimals (shifts are fractional). Height measured, not stored.
- `data-box-id` is random; the merge matches boxes by it.
- Positions are applied at render (`style.left/top/width`) and removed by
  `getContent()`, never stored as style.
- Top level only: a nested box is unwrapped on load; `.text-box` wrappers in pasted
  HTML are stripped.
- **Normalization on load** (pure, `textBoxes.js`; saved only with the next edit,
  so opening never dirties a note):
  - unwrapped nodes after a box move into the box before them (where an old client
    puts text typed "at the end");
  - duplicate ids (an old client's merge keeps both copies): the second gets a new id;
  - missing or invalid geometry: placed below the lowest content at default width,
    text never dropped.
- **Notes without boxes** parse, serialize and merge byte-identically (tested).
- DOM order = creation order, stable; a move changes only attributes (else the
  merge would see delete + insert).

### 3.2 Shift record

Boxes follow recorded shifts like strokes: `data-y0` (position as set), `data-at`
(its stamp), `data-seen` (shifts seen then). The shown `data-y` is `data-y0` with
the unseen shifts replayed (`boxShifts.replayFrom`). Old clients drop the record;
a box without `data-seen` is never replayed. Details in
[pdf_pages_design.md](pdf_pages_design.md) §4.1 and §9 R9.

## 4. Editor architecture

### 4.1 Components

- **`TextLayer`**: the container (`top/left`
  and `scale()`), the toolbar, `getContent()` / `setContentSilently()` /
  `replaceContent()` over all boxes, debounced save and history, content height,
  search highlights, task checkboxes, the active box and the one Trumbowyg.
- **`TextBox`**: one per box, main box included: element, geometry, chrome, stored
  HTML string, static rendering.
- `getContent()` serializes main box children, then each wrapper (attributes from
  the model; inner HTML from the editor for the active box, the stored string
  otherwise) and runs the clean-up (checkboxes, search marks, hint labels) once.
- `setContentSilently(html)` splits by `.text-box` and updates boxes by id, so undo
  and take-in re-render only changed boxes.

### 4.2 One Trumbowyg, on the active box

Activating mounts Trumbowyg; leaving destroys it and renders static, sanitized
HTML. At most one instance exists.

Why: Trumbowyg's workarounds (button pane in the vertical toolbar, dropdown
positioning, table-button proxy, mousedown focus guard, sprite injection, `<base>`
removal) run once per mount; memory does not grow with boxes; static boxes
look like the thumbnail and export.

Rules:

- **No layout shift**: static and active rendering share the CSS; Trumbowyg's
  wrappers add no padding, margin or `min-height`. Tested: lines stay within 0.5 px.
- **Mounting is not an edit**: a box keeps its stored string unless the editor's
  HTML differs from what it showed right after mounting (`tbwchange` fires on
  arrow-key keyup too). Trumbowyg's `destroy()` leaves its `editor-box` wrapper; the
  layer removes it.
- **Mount and focus inside the tap**, synchronously: Android opens the keyboard
  only for a focus made in the gesture.
- **Caret where tapped**: `caretPositionFromPoint` (fallback `caretRangeFromPoint`);
  in the continue zone at the end of the box.
- **Toolbar without an active box**: a disabled static copy; tooltip "Tap into a
  text, or on the page to start one".
- Mount budget: one frame (16 ms) from tap to caret on a mid-range Android tablet.
- `TextTaskManager`, `SelectionFloatingBar`, paste and search use delegation on the
  layer root, covering all boxes.
- **Task orphan cleanup scans every box** (scanning only the active one would
  delete the tasks of all others).
- **Live take-in keeps the caret in its box** (`caretMapping.js`).
- A keystroke serializes only the active box (pasted base64 images can be large).
- Undo with an active box: its new HTML goes into its editor, other boxes re-render;
  an undo removing the active box leaves it first.

### 4.3 Layout and rendering

- The main box is in normal flow; other boxes `position: absolute`. Padding
  `4px 8px`, no task gutter (checkboxes are inline; a gutter would move text when
  the first task appears).
- Same font (Inter, bundled), size and 24 px line as the main text. A different wrap
  on another device moves only text inside that box.
- **Content height** = max(main box bottom, every box's bottom) + margin; one
  `ResizeObserver` per box → `onHeightChange`.
- **Frame**: a faint 1 px frame on every box in every mode and read-only view (theme
  token, all themes); stronger with handles on the active box. UI only, never
  stored or exported.
- **The implicit main box hugs its text**: its frame and hit area reach the widest
  line + 48 px, so a tap beside legacy text creates a box.
- Overlaps: DOM order, the active box raised. A growing box covers what is below;
  nothing is pushed down.
- Boxes are below the ink.

## 5. Interaction

Text mode only; otherwise boxes are visible but not interactive. Read-only: no
chrome, no editing.

| Action | Behaviour |
|---|---|
| **Create** | tap on empty page (any input): an empty focused box, caret at the tap, snapped to the grid. Not content until it holds text, so a mistaken tap stores nothing; emptied boxes disappear |
| **Continue** | tap within 48 px (two lines) below a box's last line, inside its column: caret at its end (adding a paragraph if more than a line below). Also for the active box |
| **Leave** | tap on empty page while a box is active: only leaves it (blur, keyboard closes, an empty box removed). Same on every input |
| **Edit** | tap into a box |
| **Move** | drag the handle bar on the active or hovered box: at least 24 px tall, counter-scaled by `1/zoom`. Snapped to the grid; an axis moved less than half a step keeps its value. Clamped to `0 ≤ x`, `x + w ≤ 1200`, `y ≥ 0` |
| **Resize** | drag the right edge: width only, min 80 px, snapped. Grab area 24 px (40 px with a coarse pointer) around a thin visible bar |
| **Delete** | ⋮ menu on the move bar (an × there is too easy to hit), or Delete/Backspace in an empty box; empty boxes are removed on blur. The implicit main box just renders nothing |
| **Esc** | leaves the box. No Tab between boxes |
| **Undo** | every change, move, resize, create and delete is a `TextChangeCommand`, pushed on release |

- **Pointer routing**: mouse and pen activate on press (drag selects text at once),
  touch on the tap (a moving finger pans). A drag creates nothing. While an image is
  selected, presses belong to it (move it, or deselect it elsewhere).
- **Width near the right edge**: 400 px, else the room left down to 200 px, else
  moved left to be 200 px and end at the edge.
- **Snap grid** from the background (same table as `drawBackgroundPattern` in
  `noteRenderer.js`): ruled `y` 20/30/40 px; grid `x` and `y` 20/30/40 px; plain
  `y` 24 px, `x` 8 px. The text's own line height stays 24 px.
- **Tap vs pan vs pinch**: `_textModePanState` in `NoteCanvas`; only a touch that
  stays under the drag threshold is a tap. Pans, pinches and taps that end a
  momentum scroll never create a box.
- **Lasso**: strokes only.

## 6. Merge and sync

`content` stays one string, so storage, sync, the Nextcloud write path, LiveText
and the baseline are unchanged. `textMerge.js` merges **boxes by id**:

- Implicit main box: the block merge.
- Box on both sides: each geometry value from the side that changed it against the
  base; both changed → the newer position stamp (`data-at`) wins, else the primary
  side. Positions compare as set (`data-y0`, not the replayed `data-y`). Inner HTML
  is block-merged as a document of its own; conflicts stay inside the box.
- Box on one side: new (kept) or deleted on the other; deleted unless this side
  changed it (delete vs edit keeps the edit).
- Order: the primary side's boxes, then the other side's new ones.
- A side that wrapped the main box: the other side's edits of the main text merge
  into that box, not back at the origin.
- Duplicated or lost ids from old clients get deterministic replacements (`id~2`)
  in the merge; random ids only on load.
- Without these rules "A moved the box, B typed in it" would give two copies.
- `textMerge.boxes.property.test.js`: random box and paragraph edits on both sides;
  convergence, idempotency, nothing lost, one box per id (1,000 seeds once, 60 in
  the suite).

Old clients treat a box as an opaque block: lossless (a concurrent move and edit
gives two copies, the user removes one).

## 7. Insert space

- Boxes whose `y` is below the line move with strokes and media; a box crossing the
  line stays (as strokes, by their top).
- `ShiftContentCommand` records the box ids and moves them through the text layer
  (`moveBoxes(ids, dy)`) both ways: one undo step. Pending typing becomes its own
  undo step first.
- A wrapped main box moves like any box (it usually crosses the line and stays); the
  implicit main box never moves. Making flowing text follow the ink is a separate
  topic (`investigations/TEXT_LAYER_CROSS_DEVICE_OFFSET.md`).

## 8. Other readers of `content`

| Reader | Behaviour |
|---|---|
| Search | matching on the note's words only (`searchableText`, so attributes like "400" do not match); highlighting walks the layer root |
| Text tasks | delegation on the layer root; "jump to task" scrolls to the span inside its box |
| LiveText, conflict hints | unchanged; hints stay in their box |
| Thumbnail, PDF export | boxes at their position, no frame, from one stylesheet (below) |
| Conflict previews, MCP | HTML with boxes in reading order (by `y`, then `x`; `inReadingOrder`) |
| MCP writing | none yet (no write tool) |
| Overview card | the thumbnail; a text task is found by id wherever its box is |
| `hasContent` | any text in any box |
| Backup and restore | none (content is opaque) |

- **One stylesheet**: `src/styles/textBoxes.css` (scoped to `.text-boxes`) serves
  the editor, the thumbnail and the export's iframe (inlined with `?inline`, plus
  the `@font-face` rules for Inter); `renderStaticTextBoxes` (`textBoxesDom.js`)
  builds the same elements.
- **Task checkboxes in thumbnail and export**: text tasks as in the editor (done
  ones struck through), stroke tasks left of their ink (`taskCheckboxes.js`); in the
  export drawn into the text layer, so they land on the right page.

## 9. Later

- Box style: background colour, a border that exports.
- Snap guides against other boxes and ink.
- MCP: create and position boxes.

## 10. Images in text mode

### 10.1 Why not inline images

- A base64 `<img>` in `content` cannot be moved or resized, inflates the note
  JSON, every upload, search and undo snapshot, and forms one huge merge block.
- A remote `<img src="https://…">` from pasted web HTML tracks the user and breaks
  under the Nextcloud CSP.

### 10.2 Pasted and dropped images become page images (D11)

- **Paste**: the text-mode paste handler hands `image/*` files to
  `insertImageFiles(files, at)` (also used by picker and camera).
- **Position**: at the caret (left edge of the box's text column, just below the
  caret's line); without a caret, the viewport centre. Default size and clamping
  apply.
- **Drop**: at the drop point. Works in the Nextcloud app; not on Windows (Tauri's
  `dragDropEnabled` swallows file drops, and turning it off would let any other drop
  navigate the window); Android checked by hand.
- The text editor and its caret stay as they are: the insert is one
  `InsertMediaCommand`. The app stays in text mode with the image selected.
- Trade-off: the image is not inline, so it does not move when lines are added
  above it. That matches the page model: boxes and images are placed objects.

### 10.3 Images in pasted HTML

`<img>` is removed (a `paste` handler sanitizes `text/html` with a profile without
`img` and inserts the result); other formatting stays. Not converted to page images:
fetching remote images raises CORS, CSP and privacy issues, and they are rarely
wanted. A `data:` image could be converted later.

### 10.4 Existing base64 images

Base64 images already in `content` are rendered (DOMPurify keeps them; export and
thumbnail include them), never converted automatically. In a box they are capped at its width
(`img { max-width: 100% }`). Possible later: "Move image to page".
