/**
 * Privacy promise: with a passphrase, OneDrive and Google Drive receive nothing
 * readable, neither notes nor their files (documentation/security_tests.md).
 *
 * A marker goes into a note's text, strokes, tasks and recognized text, and into
 * the bytes of its image, PDF and recording. The note is synced through the real
 * engine and provider code to the mock of each service, and everything the mock
 * stored is searched for the marker. A folder set up without encryption shows
 * that the search finds it in each kind of upload.
 */
import { fetch } from "@tauri-apps/plugin-http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOLDER_MIME } from "../__fixtures__/mockDriveServer.js";
import { signedInGoogleDrive, signedInOneDrive } from "../__fixtures__/signedInCloud.js";
import { fullSync } from "../nextcloudSync.js";
import { getFile } from "../storage.js";
import { withEncryption } from "./crypto/encryptedProvider.js";
import { PLAIN_MARKER_PATH } from "./crypto/keyManager.js";
import { withPlainFolder } from "./crypto/plainProvider.js";
import { deriveKey } from "./crypto/syncCrypto.js";
import { createDriveProvider } from "./googledrive/driveProvider.js";
import { createOneDriveProvider } from "./onedrive/onedriveProvider.js";
import { registerProvider, resetRegistryForTests, setActiveProviderId } from "./registry.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../masterPassword.js", () => ({
  isAppUnlocked: vi.fn(() => false),
  getEncryptionKey: vi.fn(() => null),
}));
vi.mock("../encryption.js", () => ({ decryptObject: vi.fn() }));
vi.mock("../secureStorage.js", () => ({
  saveSecureCredential: vi.fn(async () => {}),
  getSecureCredential: vi.fn(async () => null),
  deleteSecureCredential: vi.fn(async () => {}),
}));
vi.mock("../storage.js", async (importOriginal) => ({
  ...(await importOriginal()),
  saveFile: vi.fn(async () => "file-id"),
  getFile: vi.fn(),
  // The type and size of what getFile gives, as storage.js reads them without the content
  getFileInfo: vi.fn(async (id) => {
    const blob = await (await import("../storage.js")).getFile(id);
    return blob ? { type: blob.type, size: blob.size } : null;
  }),
  checkFileExists: vi.fn(async () => true),
  deleteFile: vi.fn(async () => {}),
  permanentlyDeleteNote: vi.fn(),
  permanentlyDeleteNotebook: vi.fn(),
  permanentlyDeleteNotesInNotebook: vi.fn(),
  getSetting: vi.fn(async () => null),
  getStorageVersion: vi.fn(async () => 1),
  isLocalEncryptionEnabled: vi.fn(async () => false),
  initStorage: vi.fn(async () => {}),
  updateNote: vi.fn(async () => {}),
  saveNote: vi.fn(async () => {}),
  getNote: vi.fn(async () => null),
  getRawNote: vi.fn(async () => null),
  getNoteBase: vi.fn(async () => null),
}));

const MARK = "QX7PrivacyCanaryZebu42";

/** The stored files of the note, each with the marker in its bytes. */
const FILES = {
  "file-image": new Blob(["\x89PNG\r\n\x1a\n", MARK], { type: "image/png" }),
  "file-pdf": new Blob(["%PDF-1.7\n", MARK], { type: "application/pdf" }),
  "file-memo": new Blob(["RIFF....WAVE", MARK], { type: "audio/wav" }),
};

const notebook = { id: "nb1", title: "Work", color: "#336699", created: 1, modified: 10 };
const note = {
  id: "n1",
  notebookId: "nb1",
  title: "Meeting",
  content: `<p>Agenda ${MARK}</p>`,
  strokes: [{ id: `stroke-${MARK}`, x: [1, 2], y: [1, 2], pressure: [0.5, 0.5], time: [1] }],
  deletedStrokes: [],
  tasks: [{ id: "t1", text: `Call ${MARK}`, modified: 20 }],
  recognition: { fullText: `written ${MARK}` },
  media: [
    { id: "m1", type: "image", fileId: "file-image", x: 0, y: 0, width: 10, height: 10 },
    { id: "m2", type: "pdf-page", fileId: "file-pdf", pageIndex: 1, x: 0, y: 0 },
  ],
  recordings: [{ id: "r1", fileId: "file-memo", name: "Memo", duration: 1 }],
  deletedRecordings: [],
  created: 1,
  modified: 20,
  version: 1,
};

const SERVICES = [
  {
    name: "OneDrive",
    id: "onedrive",
    signIn: () => signedInOneDrive(fetch),
    makeRaw: ({ http, tokenStore }) =>
      createOneDriveProvider({ http, tokenStore, retryDelayMs: 0 }),
    isFile: (node) => !node.isFolder,
  },
  {
    name: "Google Drive",
    id: "googledrive",
    signIn: () => signedInGoogleDrive(fetch),
    makeRaw: ({ http, tokenStore }) => createDriveProvider({ http, tokenStore, retryDelayMs: 0 }),
    isFile: (node) => node.gone === null && !node.isRoot && node.mimeType !== FOLDER_MIME,
  },
];

/** Sync the note to the service; returns what the service stored, path -> text (latin1). */
async function syncAndRead(service, { plain }) {
  const account = await service.signIn();
  const raw = () => service.makeRaw(account);
  if (plain) {
    account.server.seed(PLAIN_MARKER_PATH, '{"format":"plain","version":1}');
    registerProvider(service.id, () => withPlainFolder(raw()));
  } else {
    const key = await deriveKey("a passphrase", new Uint8Array(16), 1000);
    registerProvider(service.id, () => withEncryption(raw(), { getKey: async () => key }));
  }
  setActiveProviderId(service.id);

  await fullSync([notebook], [note]);

  const stored = new Map();
  for (const node of account.server.nodes.values()) {
    if (!service.isFile(node)) continue;
    stored.set(node.name ?? node.path, new TextDecoder("latin1").decode(node.bytes));
  }
  return stored;
}

beforeEach(() => {
  vi.mocked(getFile).mockImplementation(async (fileId) => FILES[fileId] ?? null);
  resetRegistryForTests();
});
afterEach(() => resetRegistryForTests());

describe.each(SERVICES)("$name", (service) => {
  it("without encryption, the marker is in the note and in each of its files (the check can see them)", async () => {
    const stored = await syncAndRead(service, { plain: true });
    const withMarker = [...stored].filter(([, text]) => text.includes(MARK)).map(([name]) => name);

    expect(withMarker.some((name) => name.includes("n1"))).toBe(true);
    for (const fileId of Object.keys(FILES)) {
      expect(
        withMarker.some((name) => name.includes(fileId)),
        fileId,
      ).toBe(true);
    }
  });

  it("with a passphrase, nothing the service stores is readable, files included", async () => {
    const stored = await syncAndRead(service, { plain: false });
    const names = [...stored.keys()];

    // The note and all three files were uploaded
    expect(names.some((name) => name.includes("n1"))).toBe(true);
    for (const fileId of Object.keys(FILES)) {
      expect(
        names.some((name) => name.includes(fileId)),
        fileId,
      ).toBe(true);
    }
    for (const [name, text] of stored) {
      expect(text.startsWith("NBE1"), `${name} is encrypted`).toBe(true);
      expect(text.includes(MARK), `${name} holds the marker`).toBe(false);
    }
  });
});
