# Search: design

Status: released. Section numbers are stable (code comments cite them).

## 1. Problem

Extracting the text of every PDF page on each search takes about 26 s on a PC
with 62 notes and about 5,000 PDF pages, shows nothing until done, and exceeds
the 10 s MCP's `search_notes` waits.

Goal: read a PDF page once, and show results as soon as they are found.

## 2. Decisions

| # | Decision |
|---|---|
| D1 | Only PDF text is stored. Text boxes and handwriting are already text in the note. |
| D2 | The store is a **cache**: never synced, never backed up, may be deleted any time. Losing it costs time, never results. |
| D3 | Own database `NoteBergPdfText` (like the MCP log). The notes database is untouched, no migration. |
| D4 | Blocks of 50 pages, each written once. A missing block *is* the work left: no queue, no job state. After a restart, work continues at the first missing block. |
| D5 | One reader for background and search; what a search reads is stored too. |
| D6 | Encrypted like the PDF itself when local encryption is on. A block in the wrong form counts as missing; switching the setting empties the store. |
| D7 | Nextcloud app: no store, no background reading (it would download every PDF). Streaming results and titles only. |
| D8 | Titles are searched. |
| D9 | One matcher (`globQueryMatches`, also used by MCP): parts of words, `*`, `?`, all words in any order, quoted phrases. |
| D10 | No sign of background reading in the UI. |

## 3. Parts

```mermaid
flowchart LR
    Overview["searchTab.js<br/>overview"] --> Search
    MCP["mcpBridge.js<br/>search_notes"] --> Search
    Search["searchNotes.js<br/>titles, text, PDFs"] --> Reader
    Indexer["pdfTextIndexer.js<br/>background"] --> Reader
    Reader["pdfText.js<br/>readPdfText"] --> Store[("NoteBergPdfText<br/>blocks of 50 pages")]
    Reader --> PDF["pdf.js worker"]
    Save["storage.saveFile"] -->|"starts a run"| Indexer
```

All in `src/modules/search/`.

| Module | Does |
|---|---|
| `pdfText.js` | the store; `readPdfText(fileId, { signal, beforePage, onPage })` returns text per page, extracts only missing blocks, stores each finished block |
| `pdfTextIndexer.js` | calls `readPdfText` for every stored PDF, one at a time |
| `searchNotes.js` | `searchNotes(query, { signal, onResult, onProgress })` and `globQueryMatches` |

Record, key `[fileId, block, pageCount]` (the keys alone tell which files are
complete):

```
{ fileId, block, pageCount, pages: [text, ...] }   // up to 50 pages
{ fileId, block, pageCount, sealed: bytes }        // the same, encrypted
```

- A file never changes under its id, so a block never goes stale.
- All pages of a file are stored; search uses only the pages the note shows.
- A page without text (a scan) is stored as "". A page or file that **fails**
  is not stored and is tried again.
- A failed write (disk full): search continues without storing; the indexer
  stops until the next start.

## 4. Background reading

- **Starts** at app start and after a PDF is saved. Import, sync, restore and
  note copy all go through `saveFile`, the only hook.
- **Each run** first deletes the text of files that no longer exist, then reads
  what is missing (no hooks in delete paths).
- **Waits** before each page until 2 s after the last pointer activity with a
  pen or a button down. Hovering and an open note do not count.
- **Pauses** while a search runs or stored data is being converted (local
  encryption switched), and continues afterwards.
- **Android closing or suspending the app** loses at most one unfinished block.
  No background service.

## 5. Search

Order:

1. Titles, from the note index.
2. Text boxes and handwriting, each note as it is loaded.
3. PDFs, one at a time: fully stored ones first, then the others.

Results:

- A note found again by a later step gets the extra badge on its existing entry.
- New entries are only added at the end, so nothing moves under the finger.

Overview: a waiting indicator above the results. While PDFs are read:
"Reading PDF 3 of 7, page 1,240 of 3,984". "No notes found" only at the end. A
new search, Clear or leaving the overview stops the running one; a stopped
search is never shown as complete.

MCP: `search_notes` stops after 8 s (`SEARCH_DEADLINE_MS`, below the server's
10 s) and returns `{ complete, results }`. With `complete: false`, asking again
finds more, since what was read is stored.

## 6. Measured

PC, 2026-12-17, WebKitGTK 2.52, a generated PDF of 4,000 pages and 120 MB.
Not yet measured on the Android tablet.

| | |
|---|---|
| first search, nothing stored | 7.3 s |
| second search | 0.08 s (encrypted: 0.15 s) |
| reading all pages in the background | 5.6 s, main thread never blocked over 6 ms |
| encrypting / decrypting the file | 0.5 s / 0.17 s |
| peak memory, all browser processes | about 1.5 GB (the number to watch on the tablet) |

Still open: whether drawing is disturbed without the 2 s rule (needs a pen).

## 7. Left out on purpose

Add only when measurements show a need.

| Left out | Why |
|---|---|
| A common interface for text sources, fingerprints | one source needs storing; add with the second (image text, transcripts) |
| Indexing text boxes and handwriting | already text |
| Index or matching workers | pdf.js already parses in a worker |
| Faster matching, trigram index | matching is not the slow part |
| Index size and "Rebuild" in Settings | D10; the store repairs itself |
| Showing or jumping to the found page | separate feature; the stored pages allow it |
