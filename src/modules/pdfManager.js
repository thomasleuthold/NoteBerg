import * as pdfjsLib from "pdfjs-dist";
// Inline the worker source as a blob URL so no HTTP request is made.
// ?url gets intercepted by SSO proxies (e.g. Yunohost); ?worker emits a separate
// asset that Vite wraps in a blob-of-blob which breaks Tauri's script-src CSP.
// ?raw inlines everything at build time; the Tauri CSP allows blob: in script-src.
import pdfjsWorkerSrc from "pdfjs-dist/build/pdf.worker.mjs?raw";
import { generateId, getFile, saveFile } from "./storage.js";

// Scanned PDFs need WASM decoders: JBig2/CCITT Fax and JPEG2000 (JPX).
// wasmUrl must be a directory prefix (trailing slash) — PDF.js appends the
// filename itself ("jbig2.wasm", "openjpeg.wasm", ...). The files live in
// public/pdfjs-wasm/ so they're copied verbatim (no hash) and reachable at a
// stable URL, and must be kept in step with the pdfjs-dist version on upgrade
// (source: node_modules/pdfjs-dist/wasm/).
//
// Both the .wasm decoders AND their *_nowasm_fallback.js counterparts are
// vendored. Missing a fallback is NOT safe: pdf.js reacts to an undecodable
// image by logging "getOperatorList - ignoring XObject" and returning an empty
// operator list, so the page renders as valid blank white with no exception for
// callers to catch. On a scanned book — where the JBig2/JPX image IS the page —
// that means silently blank pages. WasmImage#instantiateWasm falls back to
// #getJsModule() when the .wasm cannot be fetched, so the .js is the last line
// of defence whenever the wasm URL is unreachable (packaging slip, SSO proxy,
// CDN rule). The JBig2 fallback is additionally inlined into the worker at build
// time (see inlinePdfjsJbig2FallbackPlugin in vite.config.js) because its
// dynamic import() is blocked by the NC/Android CSP; the openjpeg one is not
// inlined, so it still relies on that import succeeding.
//
// Deliberately NOT vendored:
// - quickjs-eval.{js,wasm}: PDF form JavaScript, never referenced by the worker
//   build we ship.
// - qcms_bg.wasm: ICC colour correction. Fetched from wasmUrl (the same option
//   set below), so vendoring it alone would enable ICC — it is omitted because
//   it changes rendering of ICC-profiled PDFs, not because it is unreachable.
//   CMYK is a separate switch again: it needs the distinct iccUrl option, which
//   points at a different file (CGATS001Compat-v2-micro.icc).
// Resolved against this module's own URL rather than import.meta.env.BASE_URL:
// the NC build uses a relative base, and BASE_URL ('./') would resolve against
// the document URL, which differs per route. import.meta.url is always correct.
// public/ assets land next to the js/ output dir, hence the '../' hop.
const pdfWasmDirUrl = new URL("../pdfjs-wasm/", import.meta.url).href;

const _workerBlob = new Blob([pdfjsWorkerSrc], { type: "text/javascript" });
pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(_workerBlob);

/**
 * Imports a PDF file, saves it to storage, and extracts page metadata.
 * @param {File} file - The PDF file object from input
 * @returns {Promise<{
 *   fileId: string,
 *   pages: Array<{
 *     id: string,
 *     type: 'pdf-page',
 *     fileId: string,
 *     pageIndex: number,
 *     width: number,
 *     height: number,
 *     x: number,
 *     y: number
 *   }>,
 *   totalHeight: number
 * }>}
 */
export async function importPdf(file, onProgress) {
  // 1. Save the raw file to IndexedDB
  const fileId = await saveFile(file);
  onProgress?.("upload", 1, 1);

  // 2. Load the PDF to get dimensions
  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer, wasmUrl: pdfWasmDirUrl });
  const pdfDocument = await loadingTask.promise;

  const pages = [];
  let currentY = 0;

  // 3. Iterate through pages to build the vertical stack
  for (let i = 1; i <= pdfDocument.numPages; i++) {
    const page = await pdfDocument.getPage(i);
    const viewport = page.getViewport({ scale: 1.0 });

    pages.push({
      id: generateId(),
      type: "pdf-page",
      fileId: fileId,
      pageIndex: i,
      width: viewport.width,
      height: viewport.height,
      // Its size in points as shown (crop box, rotation): what a blank page
      // left by deleting it keeps (pdf_pages_design.md §6)
      pageSize: [viewport.width, viewport.height],
      x: 0,
      y: currentY,
    });

    currentY += viewport.height;
    onProgress?.("pages", i, pdfDocument.numPages);
  }

  return {
    fileId,
    pages,
    totalHeight: currentY,
  };
}

// Cache for loaded PDF documents to avoid re-fetching/re-parsing.
//
// Bounded, least recently used first. Unbounded, it kept every PDF that was
// ever rendered (overview previews of many notes) for the whole session: each
// parsed document holds its bytes in the pdf.js worker until destroy(), which
// on low-end Android is what runs the WebView out of memory.
//
// Eviction destroys the document only after a grace period: a page proxy handed
// out just before (a render or text-layer build in progress) stays usable, and
// a document requested again within the period is simply put back. A document
// lent to withPdfDocument is not destroyed while that use runs (reading every
// page of a large PDF for search can take longer than the grace period): its
// destruction waits until the last such use has ended.
export const MAX_CACHED_DOCUMENTS = 3;
const EVICTION_GRACE_MS = 30_000;
const documentCache = new Map(); // fileId -> Promise<PDFDocumentProxy>, insertion order = recency
const evicting = new Map(); // fileId -> {promise, timer}
const borrowed = new Map(); // Promise<PDFDocumentProxy> -> number of withPdfDocument uses running
const destroyWhenReturned = new Set(); // evicted while borrowed: destroyed by the last return

/** Open a stored PDF without caching it. The caller owns it and must destroy() it. */
async function openPdfDocument(fileId) {
  const blob = await getFile(fileId);
  if (!blob) {
    throw new Error(`PDF file not found: ${fileId}`);
  }
  const arrayBuffer = await blob.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer, wasmUrl: pdfWasmDirUrl });
  return loadingTask.promise;
}

/**
 * Retrieves a PDF document proxy, using cache if available.
 * @param {string} fileId
 * @returns {Promise<import('pdfjs-dist').PDFDocumentProxy>}
 */
async function getPdfDocument(fileId) {
  const cached = documentCache.get(fileId);
  if (cached) {
    // Touch: move to the most recent end
    documentCache.delete(fileId);
    documentCache.set(fileId, cached);
    return cached;
  }

  const pending = evicting.get(fileId);
  if (pending) {
    clearTimeout(pending.timer);
    evicting.delete(fileId);
    cacheDocument(fileId, pending.promise);
    return pending.promise;
  }

  const loadingTaskPromise = openPdfDocument(fileId);
  cacheDocument(fileId, loadingTaskPromise);
  // Remove failed entries so callers can retry (e.g. after sync completes)
  loadingTaskPromise.catch(() => {
    if (documentCache.get(fileId) === loadingTaskPromise) documentCache.delete(fileId);
  });
  return loadingTaskPromise;
}

function cacheDocument(fileId, promise) {
  documentCache.set(fileId, promise);
  while (documentCache.size > MAX_CACHED_DOCUMENTS) {
    const [oldestId, oldest] = documentCache.entries().next().value;
    documentCache.delete(oldestId);
    scheduleDestroy(oldestId, oldest);
  }
}

function destroyDocument(promise) {
  promise.then((doc) => doc?.destroy?.()).catch(() => {});
}

function scheduleDestroy(fileId, promise) {
  const timer = setTimeout(() => {
    if (evicting.get(fileId)?.promise !== promise) return;
    evicting.delete(fileId);
    if (borrowed.has(promise)) destroyWhenReturned.add(promise);
    else destroyDocument(promise);
  }, EVICTION_GRACE_MS);
  evicting.set(fileId, { promise, timer });
}

function borrow(promise) {
  borrowed.set(promise, (borrowed.get(promise) ?? 0) + 1);
}

function giveBack(promise) {
  const left = (borrowed.get(promise) ?? 1) - 1;
  if (left > 0) {
    borrowed.set(promise, left);
    return;
  }
  borrowed.delete(promise);
  if (destroyWhenReturned.delete(promise)) destroyDocument(promise);
}

/** Test hook: the file ids currently cached, oldest first. */
export function _cachedDocumentIds() {
  return [...documentCache.keys()];
}

/**
 * A PDF file opened for reading only (not stored): the page-selection dialog
 * shows its pages before any of them is added (pdf_pages_design.md §5.2).
 * @param {Blob} file
 * @returns {Promise<import('pdfjs-dist').PDFDocumentProxy>} destroy() it when done
 */
export async function openPdfFile(file) {
  const data = await file.arrayBuffer();
  return pdfjsLib.getDocument({ data, wasmUrl: pdfWasmDirUrl }).promise;
}

/**
 * One page drawn small, un-inverted (white paper, as the dialogs show it).
 * @param {import('pdfjs-dist').PDFPageProxy} page
 * @param {number} width - CSS px
 * @returns {Promise<HTMLCanvasElement>}
 */
export async function renderThumbnail(page, width = 160) {
  const base = page.getViewport({ scale: 1 });
  const ratio = Math.min(2, globalThis.devicePixelRatio || 1);
  const viewport = page.getViewport({ scale: (width / base.width) * ratio });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  canvas.style.width = `${width}px`;
  canvas.style.height = `${(width * base.height) / base.width}px`;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

/**
 * Loads a specific page from a stored PDF ID
 * @param {string} fileId - The ID of the stored PDF file
 * @param {number} pageIndex - 1-based page index
 * @returns {Promise<import('pdfjs-dist').PDFPageProxy>}
 */
export async function loadPdfPage(fileId, pageIndex) {
  const pdfDoc = await getPdfDocument(fileId);
  return pdfDoc.getPage(pageIndex);
}

/**
 * Get the outline (table of contents) of a stored PDF.
 * @param {string} fileId - The ID of the stored PDF file
 * @returns {Promise<Array<{title: string, pageIndex: number, destY: number|null}>>} Flattened outline entries with 1-based page indices and optional Y position in PDF coords (top-down from page top)
 */
export async function getPdfOutline(fileId) {
  try {
    const pdfDoc = await getPdfDocument(fileId);
    const outline = await pdfDoc.getOutline();
    if (!outline || outline.length === 0) return [];

    const results = [];

    async function flatten(items) {
      for (const item of items) {
        if (item.dest) {
          let dest = item.dest;
          // dest can be a string (named destination) or an array
          if (typeof dest === "string") {
            dest = await pdfDoc.getDestination(dest);
          }
          if (dest && Array.isArray(dest)) {
            const pageIndex = await pdfDoc.getPageIndex(dest[0]);
            // dest format: [pageRef, {name}, left, top, zoom]
            // top is Y in PDF coords (from bottom), null means page top
            const destTop = dest.length > 3 ? dest[3] : null;
            results.push({
              title: item.title,
              pageIndex: pageIndex + 1,
              destY: destTop,
            });
          }
        }
        if (item.items && item.items.length > 0) {
          await flatten(item.items);
        }
      }
    }

    await flatten(outline);
    return results;
  } catch (_err) {
    return [];
  }
}

/**
 * Run `use` with the document of a stored PDF.
 *
 * Reuses a cached document when one is open (the note on screen), otherwise
 * opens a private one and destroys it afterwards: search and its background
 * reader walk every PDF of every note, and caching those would evict the
 * documents actually on screen and hold every PDF in memory at once.
 *
 * @template T
 * @param {string} fileId
 * @param {(doc: import('pdfjs-dist').PDFDocumentProxy, shared: boolean) => Promise<T>} use
 *   `shared`: the document is also on screen, so its pages are not `use`'s to clean up
 * @returns {Promise<T>}
 */
export async function withPdfDocument(fileId, use) {
  const cached = documentCache.get(fileId);
  if (cached) {
    // The cache may evict it meanwhile: it is not destroyed until this use is over
    borrow(cached);
    try {
      return await use(await cached, true);
    } finally {
      giveBack(cached);
    }
  }
  const doc = await openPdfDocument(fileId);
  try {
    return await use(doc, false);
  } finally {
    Promise.resolve(doc.destroy?.()).catch(() => {});
  }
}
