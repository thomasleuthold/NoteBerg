/**
 * Search in all notes: titles, text boxes, recognised handwriting and the text
 * of PDFs. Used by the overview and the MCP tool `search_notes`.
 *
 * Results are reported as they are found, the quick sources first
 * (documentation/search_design.md §5).
 */

import { pagesInOrder } from "../pdfPageList.js";
import { getAllNotebooks, getNote, getNotesByNotebook, getQuickNotes } from "../storage.js";
import { searchableText } from "../textBoxes.js";
import { completeFiles, readPdfText } from "./pdfText.js";
import { holdPdfTextIndexer } from "./pdfTextIndexer.js";

/**
 * @typedef {{note: object, titleMatch: boolean, contentMatch: boolean,
 *   recognitionMatch: boolean, pdfMatch: boolean}} SearchResult
 */

/**
 * @param {string} rawQuery - words (all must appear), `*` and `?` wildcards, or a quoted phrase
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - stops the search
 * @param {(result: SearchResult) => void} [options.onResult] - a note was found, or
 *   found in one more place (the same object again, with one more match set)
 * @param {(progress: {pdf: number, pdfs: number, page: number, pages: number}) => void}
 *   [options.onProgress] - while the text of PDFs has to be read first
 * @returns {Promise<{results: SearchResult[], complete: boolean}>} `complete` is false
 *   when it was stopped
 */
export async function searchNotes(rawQuery, { signal, onResult, onProgress } = {}) {
  const results = new Map(); // note id -> SearchResult
  const stopped = () => Boolean(signal?.aborted);
  const check = (note, kind, text) => {
    if (stopped() || !globQueryMatches(rawQuery, text)) return;
    let result = results.get(note.id);
    if (!result) {
      result = {
        note,
        titleMatch: false,
        contentMatch: false,
        recognitionMatch: false,
        pdfMatch: false,
      };
      results.set(note.id, result);
    }
    result[kind] = true;
    onResult?.(result);
  };

  // What has to be read is read here, at once, not by the background reader
  const release = holdPdfTextIndexer();
  try {
    const notebooks = await getAllNotebooks();
    const lists = await Promise.all([
      getQuickNotes(),
      ...notebooks.map((notebook) => getNotesByNotebook(notebook.id)),
    ]);
    const indexes = lists.flat();
    for (const index of indexes) check(index, "titleMatch", index.title || "");

    const pdfNotes = [];
    await Promise.all(
      indexes.map(async (index) => {
        try {
          const note = await getNote(index.id);
          if (!note) return;
          // The text, not the markup: a box's position or a class name is no match
          check(index, "contentMatch", searchableText(note.content || ""));
          check(index, "recognitionMatch", note.recognition?.fullText || "");
          const files = shownPages(note.media);
          if (files.size > 0) pdfNotes.push({ index, files });
        } catch (error) {
          console.warn(`[Search] Could not search note ${index.id}:`, error);
        }
      }),
    );

    const stored = await completeFiles();
    const isReady = ({ files }) => [...files.keys()].every((fileId) => stored.has(fileId));
    pdfNotes.sort((a, b) => isReady(b) - isReady(a));
    const pdfs = pdfNotes.reduce((count, { files }) => count + files.size, 0);
    let pdf = 0;
    for (const { index, files } of pdfNotes) {
      const texts = [];
      for (const [fileId, pageNumbers] of files) {
        if (stopped()) break;
        pdf++;
        const onPage = (page, pages) => onProgress?.({ pdf, pdfs, page, pages });
        try {
          const { pages } = await readPdfText(fileId, { signal, onPage });
          texts.push(...pageNumbers.map((number) => pages[number - 1] ?? ""));
        } catch (error) {
          if (!stopped()) console.warn(`[Search] Could not read PDF ${fileId}:`, error);
        }
      }
      check(index, "pdfMatch", texts.join("\n"));
    }
    return { results: [...results.values()], complete: !stopped() };
  } finally {
    release();
  }
}

/** The pages a note shows, per PDF file: pages it deleted stay in the file. */
function shownPages(media) {
  const files = new Map(); // fileId -> 1-based page numbers, document order
  for (const page of pagesInOrder(media)) {
    if (!page.fileId) continue;
    if (!files.has(page.fileId)) files.set(page.fileId, []);
    files.get(page.fileId).push(page.pageIndex);
  }
  return files;
}

/**
 * Case-insensitive glob match ("*" = any run of characters incl. none, "?" =
 * exactly one character, anything else literal), unanchored — true if the
 * pattern matches anywhere in `text`, mirroring the previous implementation
 * (a regex .test() with no ^/$ anchors and "*"/"?" mapped to ".*"/".").
 *
 * Implemented as a linear two-pointer scan (the standard non-recursive
 * wildcard-matching algorithm), NOT a regex — a regex built by translating
 * "*" to ".*" is catastrophic-backtracking: measured empirically, a 3-
 * wildcard query against 800 characters of non-matching content took 41
 * SECONDS (single-threaded JS, so this froze the whole app, not just
 * search), and 2 wildcards were already badly non-linear (2000 chars: 3.2s;
 * 4000 chars: 24s). A wildcard-count cap doesn't fix this — 2 adjacent
 * wildcards are already enough for exponential blowup, so a cap tight enough
 * to be safe (1 wildcard) still isn't linear and defeats normal glob usage.
 * This scan is provably O(pattern length * text length) with no
 * backtracking regardless of wildcard count or position — confirmed
 * empirically: 50 wildcards against 500,000 characters resolves in ~11ms.
 *
 * Reachable with an attacker/LLM-controlled query via MCP's search_notes
 * tool (mcpBridge.js), not just a person typing into the search box, so
 * safety can't depend on "no one would type that".
 */
function globQueryMatches(rawQuery, text) {
  const haystack = text.toLowerCase();

  // A query of several words matches when *every* word appears somewhere in the
  // text, in any order — not only when they happen to be adjacent.
  //
  // The single-substring behaviour this replaces was a poor fit for recognized
  // handwriting in particular: `fullText` is assembled by joining per-word
  // transcriptions, so word order and spacing reflect what the recognizer
  // emitted rather than how the user remembers the sentence. Searching "goal
  // add" for a note reading "The goal is to add..." found nothing, which reads
  // as recognition having failed when it had actually worked.
  //
  // A quoted query keeps the old exact-phrase behaviour for when adjacency is
  // what the user means.
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;

  const quoted = query.length >= 2 && query.startsWith('"') && query.endsWith('"');
  const terms = quoted ? [query.slice(1, -1)] : query.split(/\s+/).filter(Boolean);

  return terms.every((term) => matchesAnywhere(term, haystack));
}

/**
 * Whether one term (possibly containing "*"/"?") occurs anywhere in `haystack`.
 *
 * @param {string} term - already lowercase
 * @param {string} haystack - already lowercase
 * @returns {boolean}
 */
function matchesAnywhere(term, haystack) {
  // Pad with "*" on whichever side lacks one, turning the anchored scan below
  // into an unanchored "find anywhere" match without changing its algorithm.
  const withLeadingStar = term.startsWith("*") ? term : `*${term}`;
  const pattern = withLeadingStar.endsWith("*") ? withLeadingStar : `${withLeadingStar}*`;

  return wildcardMatch(pattern, haystack);
}

/** Anchored glob match: pattern must account for the entire `text`. `pattern` is assumed lowercase and to already contain any "*"/"?" wildcards. */
function wildcardMatch(pattern, text) {
  let patternIndex = 0;
  let textIndex = 0;
  let starIndex = -1; // last "*" seen in pattern, or -1 if none yet
  let starMatchIndex = 0; // how much of text the last "*" has tentatively consumed

  while (textIndex < text.length) {
    if (
      patternIndex < pattern.length &&
      (pattern[patternIndex] === "?" || pattern[patternIndex] === text[textIndex])
    ) {
      patternIndex++;
      textIndex++;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === "*") {
      starIndex = patternIndex;
      starMatchIndex = textIndex;
      patternIndex++;
    } else if (starIndex !== -1) {
      // Mismatch after a "*": let the "*" absorb one more character and retry.
      patternIndex = starIndex + 1;
      starMatchIndex++;
      textIndex = starMatchIndex;
    } else {
      return false;
    }
  }

  // Any trailing "*"s in the pattern match the empty remainder.
  while (patternIndex < pattern.length && pattern[patternIndex] === "*") patternIndex++;
  return patternIndex === pattern.length;
}
