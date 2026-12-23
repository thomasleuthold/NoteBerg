# PDF pages: design

Status: released. Section numbers (§1 to §11), decisions (D1 to D13) and merge
results (R1 to R10) are stable: code comments cite them.

A note's PDF is a **list of pages**. The user deletes pages, inserts blank pages
and adds pages from other PDFs. The PDF files are kept untouched as sources; the
page list is the document.

## Decisions

| # | Decision |
|---|---|
| D1 | One PDF document per note: pages stacked at full width from y = 0. The page list is the document, the files are its sources. Files are never rewritten or merged. |
| D2 | No free positioning or zoom of PDFs. The first import is one click, all pages. |
| D3 | Delete, insert blank and add from PDF are **one operation** (a page layout change, §4). Everything on a page moves with it. **No reorder**: it needs a new kind of shift record that old clients misread (R2). To move a page, delete it and add it again. |
| D4 | **Delete never destroys content.** An empty page is removed; a page with anything on it becomes a blank page of the same size. So delete (and "Delete PDF" = delete all pages) is one undo step. |
| D5 | Add pages from another PDF with a page selection, at start, end or after a page, through one function `addPdfPages` (also used by the Android share target). |
| D6 | Blank pages are `pdf-page` items without a file (§6). Inserted only in a note that has pages; a note left with blank pages only stays paged until its last page goes. |
| D7 | Notes without a PDF get `pageFormat` (A4/Letter, portrait/landscape); absent = A4 portrait, no migration (§8). |
| D8 | The implicit main text box is never moved or deleted by page operations, but it **counts as content** for the emptiness test. |
| D9 | Page operations are refused with a message while AI recognition runs. |
| D10 | A stroke belongs to the page holding its **top** (`minY`), the same rule the merge replays shifts by, so all devices agree (§4.2). |
| D11 | Recorded shifts are replayed on **text boxes** too (box record in its own attributes, §4.1, §9 R9). |
| D12 | A file the undo history can bring back is never deleted while the note is open (§5.4). |
| D13 | **Sync around each page operation when possible**: pull and merge, apply, push. Offline or when the pull fails, it runs locally all the same (offline first); the normal sync pushes it later. |

Rejected, in short:

| Alternative | Why not |
|---|---|
| Several PDFs placed freely on a page | breaks the page model (pages start at y = 0, full width) |
| Rewrite one merged PDF after each edit | re-upload per edit, loses the original bytes |
| Delete removes what is on the page | one wrong tap destroys handwriting; undo would need snapshots |
| Stroke owner by centre or first point | the merge replays by top: two devices would disagree |
| Blank pages in plain notes | creates paged notes on purpose (separate feature) |
| Re-stack pages on load to repair overlaps | moves pages without their ink (R10 traces) |
| Content positioned relative to its page (as pdf.js does) | a second coordinate system for every element kind, old clients garbled. Reopen if reorder comes back |

## 1. Goal

- Edit the page list: delete pages, insert blank pages (A4/Letter, portrait/
  landscape), add pages from another PDF with a page selection.
- Ink, images, text boxes and recognition move with their page. No page
  operation deletes content.
- Export builds the result from the original files: text, vectors and links of
  the original pages survive, ink is drawn on top.
- Notes without a PDF can use Letter and landscape (§8).

Not goals: free placement, per-page zoom, rotating pages, editing PDF content,
form filling.

## 2. What we did not take from the feature request

| Request | Answer |
|---|---|
| Embed any number of PDFs | only as "add pages from another PDF" (still one stacked document) |
| Position PDFs like images | no: a PDF page is the page background |
| Select pages when importing | only for added pages; the first import takes all |
| Zoom PDFs like images | no: the whole canvas zooms |

## 3. Data model

A PDF page is a media item in `note.media`:

```js
{ id, type: "pdf-page", fileId, pageIndex /* 1-based */, pageSize /* [wPt, hPt] */,
  x: 0, y, width: 1200, height }
```

- Items sharing a `fileId` share one stored file, so pages of several PDFs can
  follow each other. Rendering, the text layer, search and sync read `fileId`
  and `pageIndex` from the item.
- `note.pdfSource` = file of the first page that has one (legacy reference).
- Page sizes are per page: mixed sizes and orientations work.
- `src/modules/pdfPageList.js` (pure) gives the pages in order, navigator labels
  by position, the outline's file (the outline maps onto the first PDF only),
  and the note's PDF files with their MCP attachment ids (`pdf`, `pdf-2`, ...).

## 4. One primitive: a page layout change

```mermaid
flowchart LR
    UI["page menu / Pages dialog<br/>delete, insert blank, add from PDF, undo, redo"]
    Run["pageOperationRunner.js<br/>D9 refusal, D13 sync around"]
    Plan["pdfPageLayout.js<br/>planPageLayout: moves only,<br/>emptiness test"]
    Apply["pdfPages/pageLayout.js<br/>PageLayoutCommand"]
    Shifts["note.shifts<br/>line shifts, undoes, pages: true"]
    UI --> Run --> Plan --> Apply
    Apply -->|"pages, strokes, media,<br/>text boxes, recognition"| Note[("note")]
    Apply --> Shifts
```

An operation only builds the new page list; one planner computes the moves:

- Pages keep their order (D3). A blanked page keeps its id, range and place.
- Content belongs to the page whose old range `[y0, y1)` holds its top.

| Content | Moves by |
|---|---|
| on a page that stays (blanked included) | `newY - oldY` of that page |
| on a removed page | never happens: only empty pages are removed; the planner rejects such a plan |
| below the last page | the net height change |
| above the first page, the implicit main text box | nothing |

| Content | Its top |
|---|---|
| strokes | `minY` |
| images | `y` |
| text boxes | `data-y` |
| recognition words | `yRange.top` |

- Pages are then re-stacked from 0. Content is found by binary search over the
  page ranges.
- `PageLayoutCommand` applies and undoes every page operation as one undo step.
  It keeps full copies of removed page items (R7). No content snapshot is
  needed, since nothing is removed.
- Undo of an insert is refused with a message once someone wrote on an added
  page (the step stays on the stack).
- **Emptiness test** (must be safe, not exact): a page is empty only if nothing
  overlaps it: no stroke box, image box, measured text box, nor the main text
  (D8). Recognition words do not count; their ink does.

### 4.1 Text boxes

- Assigned by `data-y`. A box taller than its page belongs to its first page.
- Moved per box in one pass: `TextLayer.shiftBoxes(Map<id, dy>)`. Selection by
  `boxesTopIn(top, bottom)`, emptiness by `boxesOverlapping(top, bottom)`.
- An active box is committed first (its typing becomes its own undo step).
- Never deleted by a page operation (D4).
- In the merge, a moved box is an ordinary box edit; a box another device set
  without having seen the operation is moved by the recorded shift (D11).
- Box record: `data-y0` (position as set), `data-at`, `data-seen`; the shown
  `data-y` is a pure function of the record and the shifts.
  `NoteVersioner.stampBoxes` stamps boxes whose position changed.

### 4.2 Stroke owner: its top

D10. With D4, the weakness of the top rule (a stroke starting just above an
edge goes with the previous page) only shows when a page is inserted or
removed between the two: visible and fixable.

### 4.3 Interactions

| Feature | Rule |
|---|---|
| AI recognition queue | page operations refused while it runs (D9); recognized words move with their ink |
| Live sync of the open note | the canvas accepts pages appearing, vanishing, moving or turning blank in a take-in. An open Pages dialog closes with a message when a take-in changes the page list, except the take-in of its own sync around (D13) |
| Read-only and shared read-only notes | page operations disabled |
| Sync around (D13) | native: the open note's single-note sync (forced, also with the sharing preview off); what it cannot handle goes through the full sync and is taken in. Nextcloud app: takes the server copy in, saves right after. Offline (browser online state) skips the sync; a failed sync is logged; the operation runs either way |
| Task checkboxes, search positions | derived from text and recognition, no cached `y` |
| Navigator, outline | follow the page order |

### 4.4 Feedback instead of confirmation

No page operation asks first: all are undoable. After a delete a notice states
the result, e.g. "2 pages removed, 1 page kept as a blank page because it has
content". The help text says removed pages stay inside the stored file (§5.5).

## 5. Behaviour

### 5.1 Page button and Pages dialog

One floating page button (`pdfPages/pageControls.js`) for the **page in view**
(the page holding the line one third down the viewport):

- Top-right of that page, 10 px in; sticks to the viewport top while the page
  is in view and slides away with its bottom edge.
- Never over the canvas's own controls (navigator toggle, sound trigger,
  fullscreen exit, share-ended banner): moves below them, or left if that
  leaves the page. Pure function `pageButtonPosition(page, viewport, reserved)`
  in `pageButtonPlacement.js`; reserved areas are measured on resize or when a
  control appears, not per frame.
- Hidden while a media item is selected, the selection bar or a context menu is
  shown, or a text box is active. Shown when the note has page items and is
  not read-only.

Menu: delete this page, insert blank page after it, add pages from PDF after
it, Pages..., Delete PDF (all pages).

Pages dialog (`pageDialogs.js`): a grid of thumbnails in document order.

- Select one or more (tap, shift/ctrl); a checkbox click toggles only its page;
  double click goes to the page.
- Delete the selection; add pages from PDF or blank, at start, end or after
  the selected page (the page in view when none is selected).
- Stays open over its own operations; closes when no page is left.
- Thumbnails (~160 px) are drawn lazily: only tiles in view, one at a time, the
  last one scrolled into view first. Not stored. Blank pages are empty sheets.
  PDF thumbnails are white in dark mode.

### 5.2 Adding pages from another PDF

1. Pick a PDF (same picker as import).
2. Choose pages (all selected by default, select all/none, range select). The
   dialog opens having read page 1 only.
3. Choose the target (§5.1).
4. `addPdfPages(noteCanvas, file, pageSelection, target)` saves the file
   (`saveFile`), creates the page items and applies the layout change. The
   first import is the same function on an empty note, without dialog, all pages.

### 5.3 Deleting pages

| Page | Result |
|---|---|
| nothing overlaps it | removed, pages below move up |
| anything overlaps it, main text included | becomes a blank page of the same size and id; nothing moves |
| already blank, with content | stays |

- A mixed selection does both in one step.
- `pdfSource` follows the first page that still has a file; it is cleared when
  none has.
- When the last page item goes, the note is a plain note again (`pageFormat`
  or A4 break lines).

### 5.4 Unused files (D12)

- Page operations never call `deleteFile`.
- Commands report `referencedFileIds()`; the history collects them, and the
  Nextcloud app's orphan cleanup (media and recordings) keeps them.
- Native: closing the note deletes the local files its history referenced and the
  stored note no longer uses (`DELETE_UNUSED_FILES`, after the last save).
- On the server, the usual cleanups remove unreferenced files.
- Native sync may remove the server copy while the note is open (it reads the
  stored note); after an undo the next sync uploads it again (pinned by a test).

### 5.5 Known limitation: deleted pages stay in the file

The source file still holds every page, in sync, backups and shared copies;
MCP returns a PDF attachment whole. Export copies only the listed pages. Stated
in the help text. Purging unused pages (rewrite with pdf-lib, re-upload, remap
`pageIndex`) is open (Q8).

## 6. Blank pages

```js
{ id, type: "pdf-page", blank: true, fileId: null, pageIndex: null,
  pageSize: [widthPt, heightPt],
  format: { size: "a4" | "letter", orientation: "portrait" | "landscape" }, // optional
  x: 0, y, width: 1200, height }
```

- **Inserted:** `pageSize` and `format` from the chosen format. The dialog
  proposes the neighbouring page's format (detected from its aspect ratio),
  else the note's `pageFormat`.
- **Left by a delete:** the item turns blank in place (same id and geometry,
  `pageSize` = the source page's crop box, no `format`). Undo restores `fileId`
  and `pageIndex`. Its text layer cache entry (keyed by page id) is dropped.
- Stays a `pdf-page`, so it is part of the stack, skipped by insert space and
  shown in the navigator. Rendering, text layer, search, export's `copyPages`
  and the sync collectors skip items without a file.
- Drawn as an outline over the note's background; not inverted in dark mode,
  so strokes on it use the normal palette, not the white-paper one.
- Counts as a page for navigator, thumbnails and export; no text layer, no
  outline entry.

## 7. Export

`exportNoteToPdf` case A:

- Pages in order of `y`; each source file loaded once with pdf-lib (one after
  the other on Android).
- PDF page: `copyPages(source, [pageIndex - 1])`; blank page:
  `addPage(pageSize)` plus the background pattern. A note with only blank pages
  still takes case A.
- Drawing ink, text, images and overflow pages is unchanged.
- One file, untouched pages: the same PDF as before (pinned by a test).
- `pdfPageLinks.js`: links to pages in the output are re-pointed there, other
  internal links dropped, external links kept; no hidden copies of linked pages.
  Form widgets are dropped (the page content still shows them). No outline.

## 8. Page format of notes without a PDF

- `pageFormat: {size: "a4" | "letter", orientation: "portrait" | "landscape"}`,
  absent = A4 portrait.
- One function in `pageGeometry.js` gives the page size in points. Used by the
  break lines, export case B, the recognition bands and the blank page dialog.
- Set in the note's Edit dialog (overview), shown only while the note has no pages.
- Changing it never moves ink: only break lines, export slices and recognition
  bands change (stated in the help text).
- A merged scalar (`noteMerge.SCALAR_FIELDS`, `noteFileOps` MERGED_FIELDS, the
  Nextcloud note schema): last setter wins, like `background`.

## 9. Merge and sync

The merge basics (per-element versions, `shifts`, `seen`, normalization) are in
[notebook_sharing_design.md](notebook_sharing_design.md) §10.7 D.

| Change | Recorded as |
|---|---|
| remove a run of pages | one line shift per contiguous run, `{y: end of run, delta: -height}`, bottom run first |
| insert pages | `{y: insertion point, delta: +height}` |
| blank a page | an edit of one page item; no shift |
| undo / redo | the inverse shift, naming what it reverses: `undoes` (R3) |
| first import | no shift (pages go in under what the note holds) |

- Page operations' shifts carry `pages: true`; pages follow those, never an
  insert space's.
- Lines are recorded 0.001 px above the page boundary (`LINE_ABOVE_BOUNDARY`),
  so content whose top is on a boundary (y = 0 included) goes with the page
  starting there.
- The planner stamps what it leaves in place where a replay of its own records
  would move it (R5).
- Pages take no part in stacking order: `assignStackingOrder` skips them, the
  merge stores them first, in document order (by `y`, then id) (R6).
- Added files travel through the normal media upload and download; a page
  whose file is still missing retries.
- The Nextcloud app runs the same page operations (`NoteCanvas`) and stores the
  same JSON; it uploads only files missing on the server (`missingNoteMedia`).

**Old clients (0.5.44 and before)** replay page operations' line shifts as
insert spaces, ignore `undoes` (display only, updated devices repair it), show
added pages but export multi-file notes wrongly, fail to render blank pages
(three retries, empty area), and drop a box's shift record. "Delete PDF" on an
old client removes only the `pdfSource` file. The changelog asks to update
every device.

### Merge test results

Property tests on random histories of three devices
(`modules/pageMerge.property.test.js` with `__fixtures__/pageReplicas.js` and a
frozen 0.5.44 merge in `__fixtures__/released/`, left alone by formatter and
linter).

| # | Result |
|---|---|
| R1 | Line shifts work with one device changing pages: merge laws hold, every element stays on its page. Excluded: content on a page another device removed concurrently. |
| R2 | Old clients: no `NaN`; the old client shows 6 of 3410 elements elsewhere (display only). A reorder record makes the old merge write `NaN`: one reason there is no reorder (D3). |
| R3 | Undo needs `undoes`: a removal's line is the page end, the undo's line its start, so replaying both moves foreign ink a page down. An element moves back by exactly what the undone shift moved it. |
| R4 | Several removed pages: one shift per run, bottom first (`normalize` replays oldest first). |
| R5 | The planner stamps unmoved elements whose replay would differ. |
| R6 | Pages have no `z`: a `z` renumbering would stamp every page and let an older layout win. |
| R7 | The command keeps whole page items: otherwise a page removed and restored twice loses its `restores`. |
| R8 | Concurrent page-list changes break the layout (230 of 2797 elements misplaced with realistic editing) unless each operation is synced around it (all correct). Hence D13. |
| R9 | Text boxes need a record: 78 of 318 boxes need a replayed shift. Record: `data-at` (stamp of the position), `data-seen`; three-way compare on the position as set; a box without `data-seen` counts as having seen every shift (old clients drop it); `data-y` keeps fractions. |
| R10 | Offline page operations on several devices need line transforms in the merge, see below. |

**R10: line transforms** (`modules/shiftTransform.js`, `noteMerge.normalize`,
`boxShifts.replayFrom`). Without them pages ignore shifts, and a shift's line is
measured in a note the replaying element no longer matches.

- Every shift records the shifts its device knew (`seen`). Insert space too.
- Before a shift is replayed on an element, its line is moved through every
  shift the element's position includes that the shift had not seen (recursive,
  memoized). An insert moves lines below it; a removal pulls lines inside it to
  its start; a page removed on two devices is removed once.
- An element moved by a delta other than the shift's own gets
  `<stamp>~<delta>` in its version; one with unseen shifts ends in `+=`
  (placed), so the released merge leaves it alone instead of undoing it.
- Copies of one edit with the same `seen` are decided by position; positions
  within 1e-4 are equal. A shift without `seen` applies raw, as before.

Result (over 1000 histories, also mixed with a released client): devices agree,
pages stay contiguous, every stroke on its page, boxes within 0.02 px. Three
devices with several offline operations each: 7 of 2449 strokes off their page. A released client: 30 of 2463 (display only).
Cost: 6000 strokes, 63 shifts, 3 concurrent operations per device merge in
133 ms; 40 against 40 operations in 1.3 s (in the storage worker).

Ink drawn on a page another device removed lands on whatever took its place:
rare, visible, not worth a rule.

## 10. Platforms

- Android: thumbnails lazy and serial (memory), dialogs at phone width with
  touch selection, export loads sources one at a time. `pdfManager` keeps every
  opened PDF for the session: watch with several large files.
- Windows and Nextcloud app: same code, mouse selection.
- Long PDFs (400 pages): lazy tiles, binary search for page ranges, renderer
  page caches invalidated once per layout change.
- No migration: existing notes are valid page lists.

## 11. Open

- **Q8** Purge deleted pages from the source file (§5.5): an explicit "Remove
  unused pages from the file" action, when no undo step refers to them.
