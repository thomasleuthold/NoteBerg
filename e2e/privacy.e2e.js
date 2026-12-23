/**
 * The app's privacy promises, checked as a user would experience them, not
 * through the code that implements them (documentation/security_tests.md).
 *
 * A secret marker goes into every kind of content: typed text, handwriting,
 * recognized text, a task, an image, a recording, a PDF, and a search for it.
 * Then everything the browser keeps for the app is read back and searched for
 * the marker, without knowing the app's schema. Before encryption it must be
 * found in each place, which shows that the scan sees them; after it, nowhere.
 *
 * Why this way: until 0.5.45, "Encrypt Local Data" left PDFs, images and
 * recordings readable, while the tests of each module were green.
 */
import zlib from "node:zlib";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { BASE_TIME, buildCorpus, IDS } from "./fixtures/corpus.js";
import {
  closeSettings,
  confirmDialog,
  createQuickNote,
  insertFromMenu,
  readKeys,
  readStore,
  reloadApp,
  restoreFromSettings,
} from "./support/app.js";
import { expect, test } from "./support/fixtures.js";
import { fieldNames, findMarker, storageInventory } from "./support/privacyScan.js";

const MARK = "QX7PrivacyCanaryZebu42";
const PASSWORD = "Correct-Horse-Battery-42";

// ── Content with the marker in it ─────────────────────────────────────────────

/** The corpus's 1x1 PNG, with the marker in a text chunk: still a valid image. */
function markedPng() {
  const png = Buffer.from(buildCorpus()[corpusImagePath()].base64, "base64");
  const data = Buffer.from(`Comment\0${MARK}`, "latin1");
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write("tEXt", 4, "latin1");
  data.copy(chunk, 8);
  chunk.writeUInt32BE(zlib.crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  const endOfHeader = 8 + 25; // signature, IHDR chunk
  return Buffer.concat([png.subarray(0, endOfHeader), chunk, png.subarray(endOfHeader)]);
}

/** A short silent WAV whose title tag is the marker. */
function markedWav() {
  const title = Buffer.from(`INAM${String.fromCharCode(MARK.length + 1, 0, 0, 0)}${MARK}\0`);
  const list = Buffer.concat([
    Buffer.from("LIST"),
    u32(4 + title.length),
    Buffer.from("INFO"),
    title,
  ]);
  const fmt = Buffer.concat([
    Buffer.from("fmt "),
    u32(16),
    u16(1), // PCM
    u16(1), // mono
    u32(8000),
    u32(16000),
    u16(2),
    u16(16),
  ]);
  const samples = Buffer.alloc(1600);
  const data = Buffer.concat([Buffer.from("data"), u32(samples.length), samples]);
  const body = Buffer.concat([Buffer.from("WAVE"), fmt, list, data]);
  return Buffer.concat([Buffer.from("RIFF"), u32(body.length), body]);
}
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
};

const corpusImagePath = () =>
  Object.keys(buildCorpus()).find((name) => name.endsWith(`${IDS.file}.png`));

/** The corpus, with the marker in every field of "Roadmap" that holds content, and in its notebook's description. */
function markedArchive() {
  const archive = buildCorpus({
    notes: {
      [IDS.notes.roadmap]: {
        content: `<p>Plan ${MARK}</p>`,
        // Stroke ids are free text: the marker there shows whether strokes are readable
        strokes: [
          {
            id: `stroke-${MARK}`,
            x: [100, 200],
            y: [100, 150],
            pressure: [0.5, 0.5],
            time: [BASE_TIME, BASE_TIME + 10],
            colorIndex: 0,
            width: 2,
            pointerType: "pen",
            type: "pen",
          },
        ],
        tasks: [{ id: "task-1", text: `Call ${MARK}`, modified: BASE_TIME }],
        recognition: { fullText: `written ${MARK}` },
        hasRecognition: true,
        recordings: [
          { id: "rec-1", fileId: "file-memo", name: "Memo", duration: 1, created: BASE_TIME },
        ],
      },
    },
  });
  const notebookPath = `notebooks/${IDS.notebooks.work}/_notebook.json`;
  const notebook = JSON.parse(archive[notebookPath].text);
  archive[notebookPath] = { text: JSON.stringify({ ...notebook, description: `About ${MARK}` }) };
  archive[corpusImagePath()] = { base64: markedPng().toString("base64") };
  const media = corpusImagePath().replace(/[^/]+$/, "");
  archive[`${media}file-memo.wav`] = { base64: markedWav().toString("base64") };
  return archive;
}

/** A PDF with the marker as page text, and as raw bytes in a trailing comment. */
async function markedPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([300, 400]).drawText(`Scanned ${MARK}`, { x: 20, y: 350, size: 12, font });
  const bytes = Buffer.concat([Buffer.from(await doc.save()), Buffer.from(`\n% ${MARK}\n`)]);
  return { name: "Scan.pdf", mimeType: "application/pdf", buffer: bytes };
}

// ── The journey ───────────────────────────────────────────────────────────────

async function search(page, query) {
  await page.click('.tab-btn[data-tab="search"]');
  await page.fill("#search-input", query);
  await page.press("#search-input", "Enter");
  await expect(page.locator("#search-results .nb-loader")).toHaveCount(0);
}

const pdfTextBlocks = (page) =>
  page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((db) => db.name === "NoteBergPdfText")) return [];
    const db = await new Promise((resolve) => {
      const r = indexedDB.open("NoteBergPdfText");
      r.onsuccess = () => resolve(r.result);
    });
    const rows = await new Promise((resolve) => {
      const r = db.transaction("blocks").objectStore("blocks").getAll();
      r.onsuccess = () => resolve(r.result);
    });
    db.close();
    return rows.map((row) => ({ sealed: Boolean(row.sealed) }));
  });

/** Restore the marked notes, add a marked PDF, and search for the marker. */
async function fillEveryPlace(page) {
  await page.evaluate((entries) => window.__fakeArchive.load(entries), markedArchive());
  await restoreFromSettings(page);
  await createQuickNote(page, "Scan");
  await insertFromMenu(page, "insert-pdf", await markedPdf());
  await expect.poll(async () => (await readKeys(page, "files")).length).toBe(3);
  await page.click("#nav-overview");
  await expect.poll(async () => (await pdfTextBlocks(page)).length).toBe(1);
  await search(page, MARK);
  await expect(page.locator(".search-result-title")).toHaveText(["Roadmap", "Scan"]);
}

async function switchEncryptionOn(page) {
  await page.click("#nav-settings");
  await page.click('.settings-nav__item[data-target="security"]');
  await page.locator(".toggle-switch:has(#encrypt-local-toggle)").click();
  await page.fill("#setup-password", PASSWORD);
  await page.fill("#setup-password-confirm", PASSWORD);
  await page.click("#setup-confirm-btn");
  await confirmDialog(page);
  await closeSettings(page);
  // Converting what is stored runs in the background
  const applied = async () =>
    (await readStore(page, "settings")).find((s) => s.key === "local_encryption_applied")?.value;
  await expect.poll(applied, { timeout: 20_000 }).toBe(true);
  await expect
    .poll(async () => (await pdfTextBlocks(page)).map((b) => b.sealed), { timeout: 20_000 })
    .toEqual([true]);
}

// ── Promises ──────────────────────────────────────────────────────────────────

test("with local encryption, no content can be read anywhere the app keeps data", async ({
  page,
}) => {
  await fillEveryPlace(page);

  // The scan sees every place the content is kept
  const plain = await findMarker(page, MARK);
  for (const place of [
    /^idb NoteBerg\/noteContent \["note-roadmap"\]\.content$/,
    /^idb NoteBerg\/noteContent \["note-roadmap"\]\.strokes/,
    /^idb NoteBerg\/noteContent \["note-roadmap"\]\.tasks/,
    /^idb NoteBerg\/noteContent \["note-roadmap"\]\.recognition/,
    /^idb NoteBerg\/notebooks \["nb-work"\]\.description$/,
    /^idb NoteBerg\/files \["file-pixel"\]/,
    /^idb NoteBerg\/files \["file-memo"\]/,
    /^idb NoteBergPdfText\/blocks /,
  ]) {
    expect(
      plain.some((p) => place.test(p)),
      `${place} in ${plain.join("\n")}`,
    ).toBe(true);
  }
  const pdfFile = (await readKeys(page, "files")).find((id) => !id.startsWith("file-"));
  expect(plain).toContainEqual(expect.stringContaining(`files ["${pdfFile}"]`));

  await switchEncryptionOn(page);
  expect(await findMarker(page, MARK)).toEqual([]);

  // Still usable, and still nothing readable after using it and restarting
  await search(page, MARK);
  await expect(page.locator(".search-result-title")).toHaveText(["Roadmap", "Scan"]);
  await reloadApp(page);
  await search(page, MARK);
  await expect(page.locator(".search-result-title")).toHaveText(["Roadmap", "Scan"]);
  expect(await findMarker(page, MARK)).toEqual([]);
});

/**
 * Every place the app keeps data, and how it is protected. A new database or
 * store fails this test until it is added here, with a decision; see
 * documentation/security_tests.md.
 */
const INVENTORY = {
  NoteBerg: {
    notes: "readable on purpose: the overview (titles, dates, tags, names of attachments)",
    notebooks: "names and colours readable on purpose; descriptions encrypted",
    noteContent: "encrypted",
    files: "encrypted",
    noteBase: "encrypted",
    recognitionJobs: "encrypted",
    settings: "settings; no content",
  },
  NoteBergPdfText: { blocks: "encrypted" },
  NoteBergMcpLog: {
    entries: "tool, time, token, outcome readable; arguments and errors encrypted",
  },
};

/** What the overview needs, and nothing else, may stay readable in the note index. */
const NOTE_INDEX_FIELDS = [
  "background",
  "created",
  "deleted",
  "encrypted",
  "formatVersion",
  "hasContent",
  "hasRecognition",
  "hasStrokes",
  "id",
  "lastSyncedEtag",
  "media",
  "modified",
  "notebookId",
  "pageFormat",
  "previousNotebookId",
  "purged",
  "recordings",
  "restoredAt",
  "synced",
  "tags",
  "title",
  "version",
];

test("every place the app keeps data is known, and the note index holds no content", async ({
  page,
}) => {
  await fillEveryPlace(page);
  await switchEncryptionOn(page);

  const inventory = await storageInventory(page);
  for (const [database, stores] of Object.entries(inventory)) {
    for (const store of stores) {
      expect(
        INVENTORY[database]?.[store],
        `${database}/${store} is new: decide how it is protected, then add it to INVENTORY`,
      ).toBeTruthy();
    }
  }
  expect(Object.keys(inventory)).toEqual(expect.arrayContaining(["NoteBerg", "NoteBergPdfText"]));

  const unexpected = (await fieldNames(page, "NoteBerg", "notes")).filter(
    (field) => !NOTE_INDEX_FIELDS.includes(field),
  );
  expect(unexpected, "new readable fields in the note index").toEqual([]);
});

test("without sync or AI recognition set up, nothing leaves the device", async ({ page }) => {
  const outside = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!["data:", "blob:"].includes(url.protocol) && url.origin !== new URL(page.url()).origin)
      outside.push(request.url());
  });

  // Native requests are counted per page load: a reload starts a new list
  const nativeRequests = () =>
    page.evaluate(() =>
      window.__tauriCalls.filter(({ cmd }) => cmd.startsWith("plugin:http")).map(({ cmd }) => cmd),
    );

  await fillEveryPlace(page);
  await switchEncryptionOn(page);
  const native = await nativeRequests();
  await reloadApp(page);
  await search(page, MARK);
  native.push(...(await nativeRequests()));

  expect(outside).toEqual([]);
  expect(native, "requests through the native HTTP client").toEqual([]);
});
