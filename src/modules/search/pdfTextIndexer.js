/**
 * Reads the text of stored PDFs in the background, so that a search finds it
 * ready (documentation/search_design.md §4).
 *
 * There is no queue: each run looks for PDFs whose text is not complete. It runs
 * at app start and whenever a PDF is stored (imported, synced, restored, copied).
 * Closing the app costs at most the block of pages being read.
 */

import { listPdfFileIds } from "../storage.js";
import { canStorePdfText, completeFiles, keepOnly, readPdfText } from "./pdfText.js";

/** How long after the last pen activity the next page may be read. */
const PEN_IDLE_MS = 2000;

let started = false;
let running = false;
let runAgain = false;
let holds = 0;
let current = null; // AbortController of the PDF being read
let lastPenActivity = Number.NEGATIVE_INFINITY;
const failed = new Set(); // not tried again before the next start

function onPointer(event) {
  if (event.type !== "pointermove" || event.buttons) lastPenActivity = Date.now();
}
const POINTER_EVENTS = ["pointerdown", "pointermove", "pointerup", "pointercancel"];

async function waitUntilPenIsIdle() {
  for (;;) {
    const wait = lastPenActivity + PEN_IDLE_MS - Date.now();
    if (!(wait > 0)) return;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

async function readMissing() {
  const files = await listPdfFileIds();
  await keepOnly(files);
  const complete = await completeFiles();
  for (const fileId of files) {
    if (complete.has(fileId) || failed.has(fileId)) continue;
    if (holds > 0 || !canStorePdfText()) return;
    current = new AbortController();
    const { signal } = current;
    try {
      const result = await readPdfText(fileId, { signal, beforePage: waitUntilPenIsIdle });
      if (!result.complete) failed.add(fileId);
    } catch (error) {
      if (signal.aborted) return; // the end of the hold starts the next run
      console.warn(`[PdfText] Could not read PDF ${fileId}:`, error);
      failed.add(fileId);
    } finally {
      current = null;
    }
  }
}

async function run() {
  if (!started || holds > 0) return;
  if (running) {
    runAgain = true;
    return;
  }
  running = true;
  try {
    do {
      runAgain = false;
      await readMissing();
    } while (runAgain && holds === 0);
  } catch (error) {
    console.warn("[PdfText] Reading PDFs in the background failed:", error);
  } finally {
    running = false;
  }
}

/** Start reading, now and whenever a PDF is stored. */
export function startPdfTextIndexer() {
  if (started) return;
  started = true;
  for (const type of POINTER_EVENTS)
    window.addEventListener(type, onPointer, { capture: true, passive: true });
  window.addEventListener("pdfstored", run);
  run();
}

/**
 * Stop reading until the returned function is called: a search reads what it
 * needs itself, at once.
 * @returns {() => void}
 */
export function holdPdfTextIndexer() {
  holds++;
  current?.abort();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds--;
    run();
  };
}

export function _stopForTest() {
  started = false;
  current?.abort();
  for (const type of POINTER_EVENTS) window.removeEventListener(type, onPointer, { capture: true });
  window.removeEventListener("pdfstored", run);
}
