/**
 * What a copied PDF page carries that refers to the rest of its file
 * (pdf_pages_design.md §7, from the pdf.js comparison): links to other pages,
 * and form fields.
 *
 * pdf-lib copies a page with everything it reaches: a link to another page
 * of the source drags that whole page along as an unreachable object, and
 * the link points at it. So, before copying, the source pages' annotations
 * are prepared:
 *  - a link to a page that is also in the output is unhooked, and re-pointed
 *    at that output page after the copy (relink);
 *  - a link to a page that is not in the output, or to a named destination
 *    (the output has no names), is dropped;
 *  - widgets (form fields) are dropped: outside the source's form they have
 *    no field, and form filling is a non-goal (DESIGN §1);
 *  - everything else (web links, comments, ink) is kept as it is.
 *
 * Works on pdf-lib documents; no storage.
 */

import { PDFArray, PDFDict, PDFName, PDFNull, PDFRef } from "pdf-lib";

const ANNOTS = PDFName.of("Annots");
const SUBTYPE = PDFName.of("Subtype");
const DEST = PDFName.of("Dest");
const ACTION = PDFName.of("A");
const ACTION_TYPE = PDFName.of("S");
const ACTION_DEST = PDFName.of("D");

/** The destination of a link annotation, and where it was found. */
function linkDestination(annot) {
  const dest = annot.get(DEST);
  if (dest) return { dest, inAction: false };
  const action = annot.lookupMaybe(ACTION, PDFDict);
  if (!action) return null;
  if (action.get(ACTION_TYPE) !== PDFName.of("GoTo")) return null; // URI, Launch, ...: not a page
  return { dest: action.get(ACTION_DEST), inAction: true };
}

/**
 * Prepare the pages of a source file that will be copied.
 * @param {PDFDocument} srcDoc - loaded for this export (changed in place)
 * @param {number[]} sourcePages - 0-based indices of the pages copied
 * @returns {Map<number, Array<{position: number, target: number, rest: Array}>>}
 *   per source page: annotations to re-point after the copy (by their position
 *   in the page's /Annots, the 0-based source page they go to, and the rest of
 *   the destination array, e.g. /XYZ left top zoom)
 */
export function prepareSourcePages(srcDoc, sourcePages) {
  const pages = srcDoc.getPages();
  const indexOfRef = new Map(pages.map((page, i) => [page.ref.toString(), i]));
  const wanted = new Set(sourcePages);
  const relinks = new Map();
  for (const index of wanted) {
    const page = pages[index];
    const annots = page?.node.lookupMaybe(ANNOTS, PDFArray);
    if (!annots) continue;
    const kept = [];
    const fixes = [];
    for (let i = 0; i < annots.size(); i++) {
      const entry = annots.get(i);
      const annot = annots.lookupMaybe(i, PDFDict);
      if (!annot) continue;
      const subtype = annot.get(SUBTYPE);
      if (subtype === PDFName.of("Widget")) continue;
      if (subtype === PDFName.of("Link")) {
        const found = linkDestination(annot);
        if (found) {
          const dest = srcDoc.context.lookup(found.dest);
          const first = dest instanceof PDFArray ? dest.get(0) : null;
          const target = first instanceof PDFRef ? indexOfRef.get(first.toString()) : undefined;
          // A named destination, or a page not in the output: dropped
          if (target === undefined || !wanted.has(target)) continue;
          // The rest of the destination (/XYZ left top zoom, /Fit...): plain
          // values, resolved here if given by reference, so the output never
          // holds a reference into the source file. Anything else: dropped
          const rest = [];
          let plain = true;
          for (let k = 1; k < dest.size(); k++) {
            const raw = dest.get(k);
            const value = raw instanceof PDFRef ? srcDoc.context.lookup(raw) : raw;
            if (value instanceof PDFDict || value instanceof PDFArray || value instanceof PDFRef) {
              plain = false;
              break;
            }
            rest.push(value ?? PDFNull);
          }
          if (!plain) continue;
          // Unhooked, so the copy does not take the target page along
          if (found.inAction) annot.delete(ACTION);
          else annot.delete(DEST);
          fixes.push({ position: kept.length, target, rest });
        }
      }
      kept.push(entry);
    }
    page.node.set(ANNOTS, srcDoc.context.obj(kept));
    if (fixes.length > 0) relinks.set(index, fixes);
  }
  return relinks;
}

/**
 * Re-point the unhooked links at the output pages.
 * @param {PDFDocument} outDoc
 * @param {Array<{page: import("pdf-lib").PDFPage, source: number}>} copies - the
 *   output pages copied from this source file, with their 0-based source page
 * @param {Map} relinks - from prepareSourcePages
 */
export function relinkCopiedPages(outDoc, copies, relinks) {
  // The first output page showing each source page is what a link goes to
  const outputOf = new Map();
  for (const { page, source } of copies) if (!outputOf.has(source)) outputOf.set(source, page);
  for (const { page, source } of copies) {
    const fixes = relinks.get(source);
    if (!fixes) continue;
    const annots = page.node.lookupMaybe(ANNOTS, PDFArray);
    if (!annots) continue;
    for (const { position, target, rest } of fixes) {
      const annot = annots.lookupMaybe(position, PDFDict);
      const to = outputOf.get(target);
      if (!annot || !to) continue;
      annot.set(DEST, outDoc.context.obj([to.ref, ...rest]));
    }
  }
}
