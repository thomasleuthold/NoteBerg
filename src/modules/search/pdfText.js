/**
 * The text of stored PDFs, kept so that a page is read once and not on every
 * search (documentation/search_design.md).
 *
 * A cache in a database of its own: derived data, never synced, never in a
 * backup, and it can be deleted at any time. A file never changes under its id,
 * so a stored block never goes stale, and a missing block is the work left to
 * do: there is no queue and no progress to keep.
 *
 * With local encryption on, blocks are stored encrypted like the PDF itself. A
 * block in the wrong form (the setting was switched) counts as missing.
 */

import { openDB } from "idb";
import { isLocalEncryptionEnabled } from "../storage.js";
import { decryptBytes, encryptBytes } from "../sync_providers/crypto/syncCrypto.js";

const DB_NAME = "NoteBergPdfText";
const DB_VERSION = 1;
const STORE = "blocks";
const PAGES_PER_BLOCK = 50;

const IS_NEXTCLOUD = import.meta.env.VITE_PLATFORM === "nextcloud";

let dbPromise = null;
let writeFailed = false;

/** @returns {Promise<import("idb").IDBPDatabase|null>} null where there is no store to use */
async function getDb() {
  if (IS_NEXTCLOUD) return null;
  dbPromise ??= openDB(DB_NAME, DB_VERSION, {
    upgrade(database) {
      // The page count is part of the key so that completeFiles() needs only keys
      const store = database.createObjectStore(STORE, {
        keyPath: ["fileId", "block", "pageCount"],
      });
      store.createIndex("fileId", "fileId");
    },
  }).catch((error) => {
    console.warn("[PdfText] No store for PDF text, reading PDFs on every search:", error);
    writeFailed = true;
    return null;
  });
  return dbPromise;
}

/** False once a write failed (disk full): reading ahead is then pointless until the next start. */
export function canStorePdfText() {
  return !writeFailed;
}

/** The key to store blocks with, null without local encryption. Throws while the app is locked. */
async function blockKey() {
  if (!(await isLocalEncryptionEnabled())) return null;
  const { getEncryptionKey } = await import("../masterPassword.js");
  return getEncryptionKey();
}

/** A file's stored blocks: block number -> its pages. Also how many pages the file has. */
async function loadBlocks(fileId) {
  const blocks = new Map();
  let pageCount = null;
  try {
    const records = (await (await getDb())?.getAllFromIndex(STORE, "fileId", fileId)) ?? [];
    const key = records.length > 0 ? await blockKey() : null;
    for (const record of records) {
      if (Boolean(record.sealed) !== Boolean(key)) continue;
      try {
        const pages = key
          ? JSON.parse(new TextDecoder().decode(await decryptBytes(key, record.sealed)))
          : record.pages;
        blocks.set(record.block, pages);
        pageCount = record.pageCount;
      } catch {
        // Sealed with another key: missing
      }
    }
  } catch (error) {
    console.warn("[PdfText] Could not read stored PDF text:", error);
  }
  return { blocks, pageCount };
}

async function storeBlock(fileId, block, pageCount, pages) {
  if (writeFailed) return;
  const db = await getDb();
  if (!db) return;
  let content;
  try {
    const key = await blockKey();
    content = key
      ? { sealed: await encryptBytes(key, new TextEncoder().encode(JSON.stringify(pages))) }
      : { pages };
  } catch {
    return; // locked: not stored, rather than stored readable
  }
  try {
    await db.put(STORE, { fileId, block, pageCount, ...content });
  } catch (error) {
    writeFailed = true;
    console.warn("[PdfText] Could not store PDF text, stopping until the next start:", error);
  }
}

/** The text of a page, or null when it cannot be read. */
async function readPage(doc, pageNumber, shared) {
  try {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    if (!shared) page.cleanup?.();
    return content.items.map((item) => item.str).join(" ");
  } catch (error) {
    console.warn(`[PdfText] Could not read page ${pageNumber}:`, error);
    return null;
  }
}

/**
 * The text of a stored PDF, page by page. What is stored is used, the rest is
 * read from the PDF and stored, one block at a time.
 *
 * @param {string} fileId
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - stops before the next page (rejects)
 * @param {() => Promise<void>} [options.beforePage] - awaited before a page is read from the PDF
 * @param {(page: number, pageCount: number) => void} [options.onPage] - after such a page
 * @returns {Promise<{pages: string[], complete: boolean}>} `complete` is false when
 *   a page could not be read; its text is "" then, and it is tried again next time
 * @throws when the PDF cannot be opened, or on `signal`
 */
export async function readPdfText(fileId, { signal, beforePage, onPage } = {}) {
  signal?.throwIfAborted();
  const { blocks, pageCount: knownCount } = await loadBlocks(fileId);
  const isComplete = (count) =>
    count !== null && blocks.size === Math.ceil(count / PAGES_PER_BLOCK);
  const joined = (count) =>
    Array.from({ length: Math.ceil(count / PAGES_PER_BLOCK) }, (_, i) => blocks.get(i)).flat();
  if (isComplete(knownCount)) return { pages: joined(knownCount), complete: true };

  signal?.throwIfAborted();
  const { withPdfDocument } = await import("../pdfManager.js"); // pdf.js only when needed
  return withPdfDocument(fileId, async (doc, shared) => {
    let complete = true;
    for (let block = 0; block * PAGES_PER_BLOCK < doc.numPages; block++) {
      if (blocks.has(block)) continue;
      const pages = [];
      const last = Math.min((block + 1) * PAGES_PER_BLOCK, doc.numPages);
      for (let number = block * PAGES_PER_BLOCK + 1; number <= last; number++) {
        signal?.throwIfAborted();
        await beforePage?.();
        signal?.throwIfAborted();
        pages.push(await readPage(doc, number, shared));
        onPage?.(number, doc.numPages);
      }
      // A page that failed is not "a page without text": leave the block to the next time
      if (pages.includes(null)) complete = false;
      else await storeBlock(fileId, block, doc.numPages, pages);
      blocks.set(
        block,
        pages.map((text) => text ?? ""),
      );
    }
    return { pages: joined(doc.numPages), complete };
  });
}

async function storedKeys() {
  try {
    return (await (await getDb())?.getAllKeys(STORE)) ?? [];
  } catch {
    return [];
  }
}

/** The files whose text is stored completely. @returns {Promise<Set<string>>} */
export async function completeFiles() {
  const missing = new Map(); // fileId -> blocks still missing
  for (const [fileId, , pageCount] of await storedKeys()) {
    const left = missing.get(fileId) ?? Math.ceil(pageCount / PAGES_PER_BLOCK);
    missing.set(fileId, left - 1);
  }
  return new Set([...missing].filter(([, left]) => left <= 0).map(([fileId]) => fileId));
}

/** Delete the text of every file that is not in `fileIds`. */
export async function keepOnly(fileIds) {
  const keep = new Set(fileIds);
  const db = await getDb();
  for (const key of await storedKeys()) {
    if (!keep.has(key[0])) await db.delete(STORE, key);
  }
}

/** Delete all stored text. */
export async function clearPdfText() {
  await (await getDb())?.clear(STORE);
}
