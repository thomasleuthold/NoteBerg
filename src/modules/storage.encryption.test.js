/**
 * src/modules/storage.encryption.test.js
 * Local encryption of what is stored on the device, with real cryptography:
 * files (PDFs, images, recordings), and the conversion of data stored before
 * the setting was changed, in both directions.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryIdb } from "./__fixtures__/memoryIdb.js";

const idb = vi.hoisted(() => ({ current: null }));
vi.mock("idb", () => ({ openDB: (...args) => idb.current.openDB(...args) }));

const vault = vi.hoisted(() => ({ key: null }));
vi.mock("./masterPassword.js", () => ({
  isAppUnlocked: () => vault.key !== null,
  getEncryptionKey: () => {
    if (!vault.key) throw new Error("App is locked - cannot access encryption key");
    return vault.key;
  },
}));

import {
  checkFileExists,
  convertFileEncryption,
  convertNotebookEncryption,
  convertNoteEncryption,
  copyNote,
  createNotebook,
  deleteFile,
  deleteNotebook,
  deleteUnreadableFiles,
  getAllNotebooks,
  getAllNotebooksForSync,
  getDeletedNotebooks,
  getFile,
  getFileInfo,
  getFileStats,
  getNote,
  getNoteBase,
  getNotebook,
  getRecognitionJobs,
  initStorage,
  isUnreadableFileError,
  listPdfFileIds,
  listStoredFileIds,
  listStoredNotebookIds,
  listStoredNoteIds,
  saveFile,
  saveNote,
  saveNotebook,
  saveRecognitionJob,
  setNoteBase,
  setSetting,
  updateNotebook,
} from "./storage.js";

const newKey = () =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const SECRET = "%PDF-1.7 a secret document";
const pdf = (text = SECRET) => new Blob([text], { type: "application/pdf" });
const storedFile = (id) => idb.current.row("NoteBerg", "files", id);
const storedText = async (id) => new TextDecoder().decode(await bytesOf(storedFile(id).data));
const bytesOf = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
const textOf = async (blob) => new TextDecoder().decode(await bytesOf(blob));
const encryption = (on) => setSetting("encrypt_local_data", on);

beforeEach(async () => {
  idb.current = createMemoryIdb();
  vault.key = await newKey();
  await initStorage();
});

describe("stored files", () => {
  it("are stored encrypted when local encryption is on, and read back as they were", async () => {
    await encryption(true);
    const id = await saveFile(pdf());

    expect(await storedText(id)).not.toContain("secret");
    const file = await getFile(id);
    expect(await textOf(file)).toBe(SECRET);
    expect(file.type).toBe("application/pdf");
  });

  it("are stored as they are when it is off", async () => {
    const id = await saveFile(pdf());
    expect(await storedText(id)).toBe(SECRET);
    expect(await textOf(await getFile(id))).toBe(SECRET);
  });

  it("survive encryption across several chunks", async () => {
    await encryption(true);
    const big = "0123456789abcdef".repeat(160 * 1024); // 2.5 MiB
    const id = await saveFile(pdf(big));
    expect(storedFile(id).size).toBe(big.length);
    expect((await textOf(await getFile(id))) === big).toBe(true);
  });

  it("are never stored readable: without the key, saving fails", async () => {
    await encryption(true);
    vault.key = null;
    await expect(saveFile(pdf())).rejects.toThrow(/locked/);
    expect(idb.current.rows("NoteBerg", "files")).toEqual([]);
  });

  it("report the lock instead of returning encrypted data or 'no file'", async () => {
    await encryption(true);
    const id = await saveFile(pdf());
    vault.key = null;
    await expect(getFile(id)).rejects.toThrow(/locked/);
    expect(await checkFileExists(id)).toBe(true);
  });

  it("count with their real size", async () => {
    await encryption(true);
    await saveFile(pdf());
    expect(await getFileStats()).toEqual({ count: 1, bytes: SECRET.length });
  });

  it("announce a stored PDF, and only a PDF", async () => {
    const heard = [];
    const listen = (e) => heard.push(e.detail.fileId);
    window.addEventListener("pdfstored", listen);
    const id = await saveFile(pdf());
    await saveFile(new Blob(["x"], { type: "image/png" }));
    window.removeEventListener("pdfstored", listen);
    expect(heard).toEqual([id]);
  });
});

describe("listPdfFileIds", () => {
  it("lists the PDFs, encrypted or not", async () => {
    const plain = await saveFile(pdf());
    await saveFile(new Blob(["x"], { type: "image/png" }));
    await encryption(true);
    const sealed = await saveFile(pdf());
    expect(await listPdfFileIds()).toEqual([plain, sealed]);
  });
});

describe("convertFileEncryption", () => {
  it("encrypts a file stored before encryption was switched on", async () => {
    const id = await saveFile(pdf());
    await encryption(true);

    expect(await convertFileEncryption(id)).toBe("converted");

    expect(await storedText(id)).not.toContain("secret");
    expect(storedFile(id).type).toBe("application/pdf");
    expect(await textOf(await getFile(id))).toBe(SECRET);
    expect(await convertFileEncryption(id)).toBe("unchanged");
  });

  it("encrypts files kept as ArrayBuffer by old versions", async () => {
    const id = await saveFile(pdf());
    storedFile(id).data = new TextEncoder().encode(SECRET).buffer;
    delete storedFile(id).size;
    await encryption(true);

    expect(await convertFileEncryption(id)).toBe("converted");
    expect(await textOf(await getFile(id))).toBe(SECRET);
    expect(storedFile(id).size).toBe(SECRET.length);
  });

  it("decrypts a file when encryption was switched off", async () => {
    await encryption(true);
    const id = await saveFile(pdf());
    await encryption(false);

    expect(await textOf(await getFile(id))).toBe(SECRET); // readable before, too
    expect(await convertFileEncryption(id)).toBe("converted");
    expect(await storedText(id)).toBe(SECRET);
  });

  it("keeps the original when the encrypted copy does not read back the same", async () => {
    const id = await saveFile(pdf());
    await encryption(true);
    const decrypt = vi
      .spyOn(crypto.subtle, "decrypt")
      .mockResolvedValueOnce(new TextEncoder().encode("something else").buffer);

    await expect(convertFileEncryption(id)).rejects.toThrow();

    decrypt.mockRestore();
    expect(await storedText(id)).toBe(SECRET);
  });

  it("keeps the original when the disk is full", async () => {
    const id = await saveFile(pdf());
    await encryption(true);
    idb.current.onWrite = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    await expect(convertFileEncryption(id)).rejects.toThrow("full");
    idb.current.onWrite = null;
    expect(await storedText(id)).toBe(SECRET);
  });

  it("does not bring back a file deleted meanwhile", async () => {
    const id = await saveFile(pdf());
    await encryption(true);
    const converting = convertFileEncryption(id);
    await deleteFile(id);
    await converting;
    expect(await checkFileExists(id)).toBe(false);
  });

  it("reports a file sealed with a lost key as unreadable and leaves it", async () => {
    await encryption(true);
    const id = await saveFile(pdf());
    vault.key = await newKey();
    await encryption(false);
    expect(await convertFileEncryption(id)).toBe("unreadable");
    expect(await checkFileExists(id)).toBe(true);
  });
});

describe("what getFile reports for a file it cannot read", () => {
  it("says a file sealed with another key is unreadable, but not a locked app", async () => {
    await encryption(true);
    const id = await saveFile(pdf());
    const ownKey = vault.key;

    vault.key = await newKey();
    const otherKey = await getFile(id).catch((error) => error);
    expect(isUnreadableFileError(otherKey)).toBe(true);

    vault.key = null;
    const locked = await getFile(id).catch((error) => error);
    expect(locked).toBeInstanceOf(Error);
    expect(isUnreadableFileError(locked)).toBe(false);

    vault.key = ownKey;
    expect(await textOf(await getFile(id))).toBe(SECRET);
  });
});

describe("copyNote with a file it cannot read", () => {
  it("copies the note and keeps that file by reference, as a missing one", async () => {
    await encryption(true);
    const lost = await saveFile(pdf());
    vault.key = await newKey(); // `lost` was sealed with a key this device no longer has
    const image = await saveFile(new Blob(["png"], { type: "image/png" }));
    await saveNote({
      id: "n-copy",
      notebookId: null,
      title: "Two files",
      media: [
        { id: "m1", fileId: lost, type: "image" },
        { id: "m2", fileId: image, type: "image" },
      ],
      recordings: [{ id: "r1", fileId: lost }],
    });

    const copy = await copyNote("n-copy", null);

    expect(copy.media[0].fileId).toBe(lost);
    expect(copy.recordings[0].fileId).toBe(lost);
    expect(copy.media[1].fileId).not.toBe(image);
    expect(await textOf(await getFile(copy.media[1].fileId))).toBe("png");
  });
});

describe("getFileInfo", () => {
  it("gives the type and size of an encrypted file without the key", async () => {
    await encryption(true);
    const id = await saveFile(pdf());
    vault.key = null; // locked: getFile could not read it
    expect(await getFileInfo(id)).toEqual({ type: "application/pdf", size: SECRET.length });
  });

  it("gives what getFile's Blob reports, for every way a file is stored", async () => {
    const plain = await saveFile(pdf());
    const legacy = await saveFile(pdf());
    storedFile(legacy).data = new TextEncoder().encode(SECRET).buffer;
    delete storedFile(legacy).size;
    await encryption(true);
    const sealed = await saveFile(new Blob(["x"], { type: "image/png" }));

    for (const id of [plain, legacy, sealed]) {
      const blob = await getFile(id);
      expect(await getFileInfo(id)).toEqual({ type: blob.type, size: blob.size });
    }
    expect(await getFileInfo("no-such-file")).toBeNull();
    expect(await getFileInfo(null)).toBeNull();
  });
});

describe("deleteUnreadableFiles", () => {
  it("drops only encrypted files, so a sync or restore can bring them back", async () => {
    const plain = await saveFile(pdf());
    await encryption(true);
    const sealed = await saveFile(pdf());

    expect(await deleteUnreadableFiles()).toBe(1);

    expect(await checkFileExists(plain)).toBe(true);
    expect(await checkFileExists(sealed)).toBe(false);
  });
});

describe("convertNoteEncryption", () => {
  const note = {
    id: "n1",
    notebookId: null,
    title: "Diary",
    content: "dear diary",
    strokes: [{ id: "s1", points: [1, 2] }],
    media: [{ id: "m1", fileId: "f1", type: "image" }],
    tasks: [{ id: "t1", text: "buy milk" }],
    recognition: { fullText: "scribble" },
    recordings: [{ id: "r1", fileId: "f2", name: "Memo" }],
    version: 4,
    modified: 1234,
    synced: true,
    lastSyncedEtag: "e1",
  };
  const index = () => idb.current.row("NoteBerg", "notes", "n1");
  const content = () => idb.current.row("NoteBerg", "noteContent", "n1");

  it("encrypts a note written before, without marking it as changed", async () => {
    await saveNote(note);
    await setNoteBase("n1", "base text");
    const before = { ...index() };
    await encryption(true);

    expect(await convertNoteEncryption("n1")).toBe("converted");

    expect(JSON.stringify(content())).not.toMatch(/dear diary|scribble|buy milk/);
    expect(JSON.stringify(idb.current.rows("NoteBerg", "noteBase"))).not.toContain("base text");
    expect(index()).toEqual({ ...before, encrypted: true });
    expect(await getNote("n1")).toMatchObject({
      content: "dear diary",
      tasks: note.tasks,
      media: note.media,
    });
    expect(await getNoteBase("n1")).toBe("base text");
    expect(await convertNoteEncryption("n1")).toBe("unchanged");
  });

  it("decrypts a note when encryption was switched off", async () => {
    await encryption(true);
    await saveNote(note);
    await setNoteBase("n1", "base text");
    await encryption(false);

    expect((await getNote("n1")).content).toBe("dear diary"); // readable before, too
    expect(await convertNoteEncryption("n1")).toBe("converted");

    vault.key = null; // no key needed any more
    expect(await getNote("n1")).toMatchObject({
      content: "dear diary",
      strokes: note.strokes,
      tasks: note.tasks,
      recognition: note.recognition,
      recordings: note.recordings,
    });
    expect(await getNoteBase("n1")).toBe("base text");
    expect(index()).toMatchObject({ version: 4, modified: 1234, synced: true });
  });

  it("converts what was saved while it was converting", async () => {
    await saveNote(note);
    await encryption(true);
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let edited = false;
    const spy = vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
      if (!edited) {
        edited = true;
        // The stroke worker stores a newer text in the meantime
        Object.assign(content(), { content: "a newer text" });
        Object.assign(index(), { version: 5, modified: 2000 });
      }
      return encrypt(...args);
    });

    expect(await convertNoteEncryption("n1")).toBe("converted");

    spy.mockRestore();
    expect((await getNote("n1")).content).toBe("a newer text");
    expect(index().version).toBe(5);
  });

  it("leaves a note sealed with a lost key as it is", async () => {
    await encryption(true);
    await saveNote(note);
    const before = { ...content() };
    vault.key = await newKey();
    await encryption(false);
    expect(await convertNoteEncryption("n1")).toBe("unreadable");
    expect(content()).toEqual(before);
    expect(index().encrypted).toBe(true);
  });

  it("lists what is stored, without purged notes", async () => {
    await saveNote(note);
    await saveNote({ ...note, id: "n2" });
    Object.assign(idb.current.row("NoteBerg", "notes", "n2"), { purged: true });
    const id = await saveFile(pdf());
    expect(await listStoredNoteIds()).toEqual(["n1"]);
    expect(await listStoredFileIds()).toEqual([id]);
  });
});

describe("recognition jobs", () => {
  const job = { id: "j1", noteId: "n1", title: "Diary", bandResults: [{ text: "secret words" }] };

  it("keep the text recognised so far encrypted", async () => {
    await encryption(true);
    await saveRecognitionJob(job);
    expect(JSON.stringify(idb.current.rows("NoteBerg", "recognitionJobs"))).not.toContain("secret");
    expect(await getRecognitionJobs()).toEqual([job]);
  });

  it("are left out when they cannot be read", async () => {
    await encryption(true);
    await saveRecognitionJob(job);
    vault.key = await newKey();
    expect(await getRecognitionJobs()).toEqual([]);
  });

  it("stay as they are without encryption", async () => {
    await saveRecognitionJob(job);
    expect(idb.current.rows("NoteBerg", "recognitionJobs")).toEqual([job]);
    expect(await getRecognitionJobs()).toEqual([job]);
  });
});

describe("notebook descriptions", () => {
  const ABOUT = "notes about the divorce";
  const stored = (id) => JSON.stringify(idb.current.row("NoteBerg", "notebooks", id));

  it("are stored encrypted, and every read gives them back as they were", async () => {
    await encryption(true);
    const { id } = await createNotebook({ title: "Private", description: ABOUT });

    expect(stored(id)).not.toContain("divorce");
    expect(stored(id)).toContain("Private"); // the name stays readable, for the overview
    expect((await getNotebook(id)).description).toBe(ABOUT);
    expect((await getAllNotebooks())[0].description).toBe(ABOUT);
    expect((await getAllNotebooksForSync())[0].description).toBe(ABOUT);
    await deleteNotebook(id);
    expect((await getDeletedNotebooks())[0].description).toBe(ABOUT);
    expect(stored(id)).not.toContain("divorce");
  });

  it("stay encrypted through an update, a change of something else, and a sync", async () => {
    await encryption(true);
    const { id } = await createNotebook({ title: "Private", description: "first" });

    expect((await updateNotebook(id, { description: ABOUT })).description).toBe(ABOUT);
    expect(stored(id)).not.toContain("divorce");
    await updateNotebook(id, { color: "#000000" });
    expect((await getNotebook(id)).description).toBe(ABOUT);

    // What sync and restore write: a whole record, readable
    await saveNotebook({ ...(await getNotebook(id)), description: `${ABOUT} again` });
    expect(stored(id)).not.toContain("divorce");
    expect((await getNotebook(id)).description).toBe(`${ABOUT} again`);
  });

  it("are never stored readable: without the key, saving one fails", async () => {
    await encryption(true);
    vault.key = null;
    await expect(createNotebook({ title: "Private", description: ABOUT })).rejects.toThrow(
      /locked/,
    );
    expect(JSON.stringify(idb.current.rows("NoteBerg", "notebooks"))).not.toContain("divorce");
  });

  it("read as empty when they cannot be decrypted, so the notebook still shows", async () => {
    await encryption(true);
    const { id } = await createNotebook({ title: "Private", description: ABOUT });
    vault.key = await newKey();
    expect(await getNotebook(id)).toMatchObject({ title: "Private", description: "" });
  });

  it("stay as they are without encryption", async () => {
    const { id } = await createNotebook({ title: "Open", description: ABOUT });
    expect(idb.current.row("NoteBerg", "notebooks", id).description).toBe(ABOUT);
  });

  it("are converted when the setting changes, without marking the notebook as changed", async () => {
    const { id } = await createNotebook({ title: "Private", description: ABOUT });
    const before = idb.current.row("NoteBerg", "notebooks", id);
    expect(await listStoredNotebookIds()).toEqual([id]);

    await encryption(true);
    expect(await convertNotebookEncryption(id)).toBe("converted");
    expect(stored(id)).not.toContain("divorce");
    const after = idb.current.row("NoteBerg", "notebooks", id);
    expect([after.modified, after.version, after.synced]).toEqual([
      before.modified,
      before.version,
      before.synced,
    ]);
    expect(await convertNotebookEncryption(id)).toBe("unchanged");

    await encryption(false);
    expect(await convertNotebookEncryption(id)).toBe("converted");
    expect(idb.current.row("NoteBerg", "notebooks", id).description).toBe(ABOUT);
  });

  it("sealed with a lost key are reported as unreadable and left", async () => {
    await encryption(true);
    const { id } = await createNotebook({ title: "Private", description: ABOUT });
    vault.key = await newKey();
    await encryption(false);
    expect(await convertNotebookEncryption(id)).toBe("unreadable");
  });
});
