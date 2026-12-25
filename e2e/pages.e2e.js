/**
 * Page operations in the built app (pdf_pages_design.md §5): the floating page
 * button, delete (removed or blanked), undo, inserting a blank page. Real
 * pdf.js, real canvas, real storage (IndexedDB); Tauri mocked.
 */
import { PDFDocument } from "pdf-lib";
import { colourPdf } from "./fixtures/media.js";
import {
  countCanvasPixels,
  createQuickNote,
  drawStroke,
  insertFromMenu,
  readQuickNotes,
  scrollNote,
} from "./support/app.js";
import { expect, test } from "./support/fixtures.js";
import { expectVisiblySelected } from "./support/styles.js";

const RED = [220, 40, 40];
const GREEN = [40, 170, 70];
const BLUE = [40, 80, 220];
const ON_SCREEN = 5000;

async function storedPages(page) {
  const [note] = await readQuickNotes(page);
  return (note?.media ?? []).filter((m) => m.type === "pdf-page").sort((a, b) => a.y - b.y);
}

async function importThreePages(page) {
  await createQuickNote(page, "Paper");
  await insertFromMenu(page, "insert-pdf", await colourPdf([RED, GREEN, BLUE]));
  await expect.poll(async () => (await storedPages(page)).length).toBe(3);
  await expect.poll(() => countCanvasPixels(page, RED)).toBeGreaterThan(ON_SCREEN);
}

async function pageMenu(page, action) {
  await page.click(".note-canvas__pdf-btn");
  await page.click(`#pdf-options-menu [data-action="${action}"]`);
}

test("Delete PDF keeps the page with ink as a blank page, removes the others, and undo brings all back", async ({
  page,
}) => {
  await importThreePages(page);
  await page.click("#nc-tool-draw");
  await drawStroke(page, [
    [0.3, 0.3],
    [0.6, 0.35],
  ]);
  await expect.poll(async () => (await readQuickNotes(page))[0]?.strokes?.length ?? 0).toBe(1);
  const [{ strokes: before }] = await readQuickNotes(page);

  await pageMenu(page, "delete-pdf");

  // No confirmation; a message says what happened (DESIGN §4.4)
  await expect(page.locator(".note-canvas__page-notice")).toBeVisible();
  await expect
    .poll(async () => (await storedPages(page)).map((p) => Boolean(p.blank)))
    .toEqual([true]);
  const [blank] = await storedPages(page);
  expect(blank.fileId).toBeNull();
  expect(blank.pageSize).toHaveLength(2);
  // The ink did not move, and the PDF is no longer drawn
  const [{ strokes: after, pdfSource }] = await readQuickNotes(page);
  expect(after[0].y).toEqual(before[0].y);
  expect(pdfSource).toBeNull();
  await expect.poll(() => countCanvasPixels(page, RED)).toBeLessThan(ON_SCREEN);

  await page.click("#nc-tool-undo");
  await expect
    .poll(async () => (await storedPages(page)).map((p) => p.pageIndex))
    .toEqual([1, 2, 3]);
  await expect.poll(() => countCanvasPixels(page, RED)).toBeGreaterThan(ON_SCREEN);
});

test("a blank page inserted after page 1 moves pages 2 and 3 down by its height", async ({
  page,
}) => {
  await importThreePages(page);
  const [, second] = await storedPages(page);

  await pageMenu(page, "pages");
  await expect(page.locator("#pages-modal-overlay .pages-dialog__tile")).toHaveCount(3);
  await page.locator("#pages-modal-overlay .pages-dialog__tile").first().click();
  // The toolbar's first button: insert empty
  await page.click("#pages-modal-overlay .pages-dialog__bar > button:nth-of-type(1)");
  // The blank page dialog: A4 portrait proposed from the A4 neighbour
  await expect(page.locator('#pages-choice-overlay [data-field="size"]')).toHaveValue("a4");
  // Over the Pages dialog, which stays open and shows the new page
  await expect(page.locator("#pages-modal-overlay")).toBeVisible();
  await page.click('#pages-choice-overlay [data-action="insert"]');
  await expect(page.locator("#pages-choice-overlay")).toHaveCount(0);
  await expect(page.locator("#pages-modal-overlay .pages-dialog__tile")).toHaveCount(4);

  await expect.poll(async () => (await storedPages(page)).length).toBe(4);
  const pages = await storedPages(page);
  expect(pages[1].blank).toBe(true);
  expect(pages[2].pageIndex).toBe(2);
  expect(pages[2].y).toBeCloseTo(second.y + pages[1].height, 3);
  const [{ shifts }] = await readQuickNotes(page);
  // The line sits a hair above the page's top, so the page moves (LINE_ABOVE_BOUNDARY)
  expect(shifts.at(-1).y).toBeCloseTo(second.y, 2);
  expect(shifts.at(-1).delta).toBeCloseTo(pages[1].height, 3);
});

const YELLOW = [235, 220, 30];
const CYAN = [30, 200, 220];
const MAGENTA = [220, 40, 200];

test("the Pages dialog shows the selected pages as selected", async ({ page }) => {
  await importThreePages(page);
  await pageMenu(page, "pages");
  const tiles = page.locator("#pages-modal-overlay .pages-dialog__tile");
  await expect(tiles).toHaveCount(3);
  await tiles.nth(1).click();
  await expect(tiles.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expectVisiblySelected(tiles.nth(1), tiles.nth(2), "selected page tile");
  // The toolbar stays on top while the pages scroll, and is one row on a wide screen
  const bar = page.locator("#pages-modal-overlay .pages-dialog__bar");
  await expect(bar).toBeVisible();
  const [barBox, bodyBox] = await Promise.all([
    bar.boundingBox(),
    page.locator("#pages-modal-overlay .pages-dialog__body").boundingBox(),
  ]);
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(bodyBox.y + 1);
  const controls = await bar
    .locator(":scope > *")
    .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
  const middles = controls.map((r) => r.top + r.height / 2);
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(5);

  // The checkbox adds to the selection; the page beside it replaces it
  await tiles.nth(2).locator("input").click();
  await expect(page.locator(".pages-dialog__tile--selected")).toHaveCount(2);
  await expect(tiles.nth(2).locator("input")).toBeChecked();
  await tiles.nth(0).click();
  await expect(page.locator(".pages-dialog__tile--selected")).toHaveCount(1);
});

test("the Pages dialog stays open after a delete and an undo, and a double click goes to the page", async ({
  page,
}) => {
  await importThreePages(page);
  await pageMenu(page, "pages");
  const tiles = page.locator("#pages-modal-overlay .pages-dialog__tile");
  await tiles.nth(0).click();
  await page.click('#pages-modal-overlay [data-action="delete"]');
  await expect(tiles).toHaveCount(2);
  await expect.poll(async () => (await storedPages(page)).length).toBe(2);
  // The message shows in the dialog, not behind it
  await expect(page.locator("#pages-modal-overlay .note-canvas__page-notice")).toBeVisible();
  await page.keyboard.press("Control+z");
  await expect(tiles).toHaveCount(3);

  await tiles.nth(2).dblclick();
  await expect(page.locator("#pages-modal-overlay")).toHaveCount(0);
  await expect.poll(() => countCanvasPixels(page, BLUE)).toBeGreaterThan(ON_SCREEN);
});

test("pages chosen from a second PDF go after the target, push the ink below down, undo puts it back, and the export has both", async ({
  page,
}) => {
  test.setTimeout(90_000); // two imports, an insert and an export of 5 pages
  await page.evaluate(() => {
    window.__tauriHandlers.save_pdf = (args) => {
      window.__savedPdf = args;
      return "C:/e2e/Paper.pdf";
    };
  });
  await importThreePages(page);
  // Ink on page 2, below where the new pages go (after page 1)
  await page.click("#nc-tool-draw");
  await scrollNote(page, 2600);
  await drawStroke(page, [
    [0.3, 0.3],
    [0.6, 0.35],
  ]);
  await expect.poll(async () => (await readQuickNotes(page))[0]?.strokes?.length ?? 0).toBe(1);
  const [{ strokes: before }] = await readQuickNotes(page);
  const [firstPage] = await storedPages(page);
  expect(before[0].y[0]).toBeGreaterThan(firstPage.y + firstPage.height);
  const firstFile = firstPage.fileId;

  // The Pages dialog, page 1 as the target, "insert from", the second PDF
  await pageMenu(page, "pages");
  await page.locator("#pages-modal-overlay .pages-dialog__tile").first().click();
  const chooser = page.waitForEvent("filechooser");
  await page.click("#pages-modal-overlay .pages-dialog__bar > button:nth-of-type(2)");
  await (await chooser).setFiles(await colourPdf([YELLOW, CYAN, MAGENTA], "second.pdf"));

  // Pages 1 and 3 of it only
  const tiles = page.locator("#pages-choice-overlay .pages-dialog__tile");
  await expect(tiles).toHaveCount(3);
  await page.locator("#pages-choice-overlay .pages-dialog__bar > button:nth-of-type(2)").click(); // none
  await tiles.nth(0).click();
  await tiles.nth(2).click();
  await expect(page.locator("#pages-choice-overlay .pages-dialog__tile--selected")).toHaveCount(2);
  await page.click('#pages-choice-overlay [data-action="add"]');

  await expect.poll(async () => (await storedPages(page)).length, { timeout: 30_000 }).toBe(5);
  const pages = await storedPages(page);
  expect(pages[0].fileId).toBe(firstFile);
  expect(pages[1].fileId).not.toBe(firstFile);
  expect(pages[1].fileId).toBe(pages[2].fileId);
  expect([pages[1].pageIndex, pages[2].pageIndex]).toEqual([1, 3]);
  expect(pages.slice(3).map((p) => p.fileId)).toEqual([firstFile, firstFile]);
  expect(pages.slice(3).map((p) => p.pageIndex)).toEqual([2, 3]);

  // The ink below moved down by the height of the two new pages
  const [{ strokes: after, shifts }] = await readQuickNotes(page);
  const delta = shifts.at(-1).delta;
  expect(delta).toBeGreaterThan(0);
  expect(after[0].y[0]).toBeCloseTo(before[0].y[0] + delta, 3);

  // The Pages dialog stayed and shows the five pages, for the next insert
  await expect(page.locator("#pages-modal-overlay .pages-dialog__tile")).toHaveCount(5);
  await expect(page.locator("#modal-overlay")).toHaveCount(0); // the import's progress
  await page.keyboard.press("Escape");
  await expect(page.locator("#pages-modal-overlay")).toHaveCount(0);

  // The export holds the pages of both PDFs
  await page.click("#nc-tool-options");
  await page.click("#nc-export-pdf-btn");
  await expect
    .poll(() => page.evaluate(() => window.__savedPdf?.suggestedName ?? null), { timeout: 30_000 })
    .toBe("Paper.pdf");
  const bytes = Uint8Array.from(await page.evaluate(() => window.__savedPdf.bytes));
  expect((await PDFDocument.load(bytes)).getPageCount()).toBe(5);

  // One undo: pages and ink as they were
  await page.click("#nc-tool-undo");
  await expect.poll(async () => (await storedPages(page)).length).toBe(3);
  const [{ strokes: undone }] = await readQuickNotes(page);
  expect(undone[0].y[0]).toBeCloseTo(before[0].y[0], 3);
});
