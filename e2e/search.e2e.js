/**
 * Search over PDFs and the encryption of stored files, in the built app: real
 * pdf.js, real IndexedDB, real WebCrypto; Tauri mocked.
 */
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  closeSettings,
  confirmDialog,
  countCanvasPixels,
  createQuickNote,
  insertFromMenu,
  openNote,
  reloadApp,
} from "./support/app.js";
import { expect, test } from "./support/fixtures.js";

const PASSWORD = "Correct-Horse-Battery-42";

/** A PDF with a text layer: "This is page N", and a marker word on the last page. */
async function textPdf(pages, marker) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const page = doc.addPage([300, 400]);
    page.drawText(`This is page ${i}`, { x: 20, y: 350, size: 14, font });
    if (i === pages) page.drawText(marker, { x: 20, y: 300, size: 14, font });
  }
  return {
    name: "Text.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(await doc.save()),
  };
}

async function notePdf(page, title, pages, marker) {
  await createQuickNote(page, title);
  await insertFromMenu(page, "insert-pdf", await textPdf(pages, marker));
  await expect.poll(async () => (await storedFiles(page)).length).toBeGreaterThan(0);
  await expectPdfDrawn(page);
  await page.click("#nav-overview");
}

/** The open note shows its PDF: the black text of the page is on the canvas. */
const expectPdfDrawn = (page) =>
  expect.poll(() => countCanvasPixels(page, [0, 0, 0]), { timeout: 10_000 }).toBeGreaterThan(20);

/** The stored files: whether they are marked encrypted, and how their bytes start. */
function storedFiles(page) {
  return page.evaluate(async () => {
    const request = indexedDB.open("NoteBerg");
    const db = await new Promise((resolve) => {
      request.onsuccess = () => resolve(request.result);
    });
    const all = db.transaction("files").objectStore("files").getAll();
    const records = await new Promise((resolve) => {
      all.onsuccess = () => resolve(all.result);
    });
    db.close();
    return Promise.all(
      records.map(async ({ data, encrypted, type, size }) => ({
        type,
        size,
        encrypted: Boolean(encrypted),
        start: await data.slice(0, 4).text(),
      })),
    );
  });
}

/** The blocks of stored PDF text. */
function storedText(page) {
  return page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((db) => db.name === "NoteBergPdfText")) return [];
    const request = indexedDB.open("NoteBergPdfText");
    const db = await new Promise((resolve) => {
      request.onsuccess = () => resolve(request.result);
    });
    const all = db.transaction("blocks").objectStore("blocks").getAll();
    const rows = await new Promise((resolve) => {
      all.onsuccess = () => resolve(all.result);
    });
    db.close();
    return rows.map((row) => ({
      block: row.block,
      pageCount: row.pageCount,
      text: row.pages ? row.pages.join(" ") : new TextDecoder().decode(row.sealed),
      sealed: Boolean(row.sealed),
    }));
  });
}

async function search(page, query) {
  await page.click('.tab-btn[data-tab="search"]');
  await page.fill("#search-input", query);
  await page.press("#search-input", "Enter");
}
const results = (page) => page.locator(".search-result-title");

async function switchEncryption(page, { setPassword = false } = {}) {
  await page.click("#nav-settings");
  await page.click('.settings-nav__item[data-target="security"]');
  await page.locator(".toggle-switch:has(#encrypt-local-toggle)").click();
  if (setPassword) {
    await page.fill("#setup-password", PASSWORD);
    await page.fill("#setup-password-confirm", PASSWORD);
    await page.click("#setup-confirm-btn");
  }
  await confirmDialog(page);
  await closeSettings(page);
}

test("a PDF is read in the background and found by its text; a title is found too", async ({
  page,
}) => {
  await notePdf(page, "Thesis", 120, "zanzibar");
  await expect.poll(async () => (await storedText(page)).length).toBe(3);

  await search(page, "zanzibar");
  await expect(results(page)).toHaveText(["Thesis"]);
  await expect(page.locator(".search-result-sources span")).toHaveText(["PDF"]);
  await expect(page.locator("#search-results .nb-loader")).toHaveCount(0);

  await search(page, "thesis");
  await expect(results(page)).toHaveText(["Thesis"]);
  await search(page, "timbuktu");
  await expect(page.locator(".search-status")).toBeVisible();
  await expect(results(page)).toHaveCount(0);

  // Opening a result and coming back shows the search as it was
  await search(page, "zanzibar");
  await results(page).first().click();
  await page.locator(".note-canvas__overlay").waitFor();
  await page.click("#nav-overview");
  await expect(page.locator("#search-input")).toHaveValue("zanzibar");
  await expect(results(page)).toHaveText(["Thesis"]);
});

test("files follow the encryption setting, in both directions and across a restart", async ({
  page,
}) => {
  await notePdf(page, "Secret", 60, "zanzibar");
  expect(await storedFiles(page)).toMatchObject([{ encrypted: false, start: "%PDF" }]);
  await expect.poll(async () => (await storedText(page)).length).toBe(2);

  // On: the PDF stored before is encrypted, and so is its text
  await switchEncryption(page, { setPassword: true });
  await expect
    .poll(() => storedFiles(page))
    .toMatchObject([{ encrypted: true, start: "NBE1", type: "application/pdf" }]);
  await expect
    .poll(async () => (await storedText(page)).map((block) => block.sealed))
    .toEqual([true, true]);
  expect(JSON.stringify(await storedText(page))).not.toContain("zanzibar");

  // After a restart the note still shows its PDF, and search finds it
  await reloadApp(page);
  await openNote(page, "Secret");
  await expectPdfDrawn(page);
  await page.click("#nav-overview");
  await search(page, "zanzibar");
  await expect(results(page)).toHaveText(["Secret"]);

  // Off: everything readable again, without the password
  await switchEncryption(page);
  await expect.poll(() => storedFiles(page)).toMatchObject([{ encrypted: false, start: "%PDF" }]);
  await page.evaluate(() => window.__fakeKeyring.delete("master_password"));
  await reloadApp(page);
  await page.click('.tab-btn[data-tab="notes"]');
  await openNote(page, "Secret");
  await expectPdfDrawn(page);
});

test("resetting the master password keeps notes and PDFs readable", async ({ page }) => {
  await switchEncryption(page, { setPassword: true });
  await notePdf(page, "Kept", 2, "zanzibar");
  expect(await storedFiles(page)).toMatchObject([{ encrypted: true, start: "NBE1" }]);

  await page.click("#nav-settings");
  await page.click('.settings-nav__item[data-target="dangerZone"]');
  await page.click("#reset-master-password-btn");
  await confirmDialog(page); // reset?
  await expect.poll(() => storedFiles(page)).toMatchObject([{ encrypted: false, start: "%PDF" }]);
  await confirmDialog(page); // done
  await closeSettings(page);

  await reloadApp(page);
  await expect(page.locator("#unlock-modal")).toHaveCount(0);
  await openNote(page, "Kept");
  await expectPdfDrawn(page);
});
