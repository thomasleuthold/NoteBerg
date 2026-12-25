/**
 * The same multi-sync story (__fixtures__/syncScenarios.js: first upload, nothing
 * to do, a download, a merge of both sides' edits, deletions) must have the same
 * OUTCOME whichever provider the engine syncs with. The requests differ by
 * design (WebDAV versus anything else), the outcomes may not: that is what makes
 * the engine provider-neutral.
 *
 * Nextcloud runs against the stateful WebDAV mock; the other side is the
 * in-memory reference provider, which satisfies the provider contract and has
 * none of Nextcloud's behaviours (no mtime control, strong etags).
 */
import { fetch } from "@tauri-apps/plugin-http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOLDER_MIME } from "../__fixtures__/mockDriveServer.js";
import { MockGraphServer, wireGraphServer } from "../__fixtures__/mockGraphServer.js";
import { MockWebDAVServer, wireMockServer } from "../__fixtures__/mockWebDAVServer.js";
import { signedInGoogleDrive, signedInOneDrive } from "../__fixtures__/signedInCloud.js";
import { runStory } from "../__fixtures__/syncScenarios.js";
import { fullSync, hasRemoteChanges } from "../nextcloudSync.js";
import { beginSyncProgress, endSyncProgress, onSyncProgress } from "../syncProgress.js";
import { createMemoryBackend } from "./__contract__/memoryBackend.js";
import { withEncryption } from "./crypto/encryptedProvider.js";
import { PLAIN_MARKER_PATH } from "./crypto/keyManager.js";
import { withPlainFolder } from "./crypto/plainProvider.js";
import { decryptBytes, deriveKey, encryptBytes, syncPathContext } from "./crypto/syncCrypto.js";
import { createDriveProvider } from "./googledrive/driveProvider.js";
import { resetNextcloudAuthForTests } from "./nextcloud/nextcloudAuth.js";
import { createMicrosoftAuth } from "./oauth/microsoftAuth.js";
import { createChunkedSecrets } from "./oauth/secureChunks.js";
import { createTokenStore } from "./oauth/tokenStore.js";
import { noOriginFetch } from "./onedrive/http.js";
import { createOneDriveProvider } from "./onedrive/onedriveProvider.js";
import { registerProvider, resetRegistryForTests, setActiveProviderId } from "./registry.js";

vi.mock("@tauri-apps/plugin-http", () => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("../masterPassword.js", () => ({
  isAppUnlocked: vi.fn(() => false),
  getEncryptionKey: vi.fn(() => null),
}));
vi.mock("../encryption.js", () => ({ decryptObject: vi.fn() }));

const secrets = new Map();
vi.mock("../secureStorage.js", () => ({
  saveSecureCredential: vi.fn(async (key, value) => void secrets.set(key, value)),
  getSecureCredential: vi.fn(async (key) => secrets.get(key) ?? null),
  deleteSecureCredential: vi.fn(async (key) => void secrets.delete(key)),
}));

vi.mock("../storage.js", async (importOriginal) => ({
  ...(await importOriginal()),
  saveFile: vi.fn(async () => "file-id"),
  getFile: vi.fn(async () => new Blob(["test"], { type: "text/plain" })),
  // The type and size of what getFile gives, as storage.js reads them without the content
  getFileInfo: vi.fn(async (id) => {
    const blob = await (await import("../storage.js")).getFile(id);
    return blob ? { type: blob.type, size: blob.size } : null;
  }),
  checkFileExists: vi.fn(async () => false),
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
  // The story drives fullSync alone; merge baselines are recorded by sync.js,
  // which it does not run, so there is none. Said here rather than left to the
  // real store, whose closed database threw and was only logged (review 2026-12-02)
  getNoteBase: vi.fn(async () => null),
}));

const NOW = 1_700_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  secrets.clear();
  resetNextcloudAuthForTests();
  resetRegistryForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetRegistryForTests();
});

async function storyOnNextcloud() {
  secrets.set(
    "nextcloud_credentials",
    JSON.stringify({
      serverUrl: "https://cloud.example.com",
      loginName: "testuser",
      appPassword: "app-password-123",
    }),
  );
  const newServer = () => {
    const server = new MockWebDAVServer();
    wireMockServer(fetch, server);
    return server;
  };
  return runStory({ newServer, fullSync, hasRemoteChanges });
}

async function storyOnMemory(options = {}) {
  const backend = createMemoryBackend(options);
  registerProvider("memory", () => backend.provider);
  setActiveProviderId("memory");
  return runStory({ newServer: () => backend, fullSync, hasRemoteChanges });
}

/** @param {{ plain?: boolean }} [options]  plain: a folder set up without encryption (its marker is in it) */
async function storyOnOneDrive({ plain = false } = {}) {
  const server = new MockGraphServer();
  if (plain) server.seed(PLAIN_MARKER_PATH, '{"format":"plain","version":1}');
  wireGraphServer(fetch, server);
  const http = noOriginFetch(fetch);
  const keystore = new Map();
  let auth;
  const tokenStore = createTokenStore({
    storageKey: "onedrive",
    secrets: createChunkedSecrets({
      get: async (k) => keystore.get(k) ?? null,
      save: async (k, v) => void keystore.set(k, v),
      remove: async (k) => void keystore.delete(k),
    }),
    refreshTokens: (token) => auth.refreshTokens(token),
  });
  auth = createMicrosoftAuth({ http, store: tokenStore });
  const tokens = server.issueTokens();
  await tokenStore.setSession({
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresInSeconds: 3599,
  });
  registerProvider("onedrive", () => {
    const raw = createOneDriveProvider({ http, tokenStore, retryDelayMs: 0 });
    return plain ? withPlainFolder(raw) : raw;
  });
  setActiveProviderId("onedrive");
  const steps = await runStory({ newServer: () => server, fullSync, hasRemoteChanges });
  if (plain) {
    // The folder's own file was neither taken for a note nor touched
    expect(server.files.get(PLAIN_MARKER_PATH)).toBeTruthy();
    expect(new TextDecoder().decode(server.bytesOf(PLAIN_MARKER_PATH))).toBe(
      '{"format":"plain","version":1}',
    );
  }
  return steps;
}

/**
 * The story through the encryption wrapper over a backend. What the "server" shows the story
 * is decrypted, and what the story puts on it is encrypted first.
 * @param {object} options
 * @param {object} options.server  the mock of the service
 * @param {string} options.registryId
 * @param {() => object} options.makeRaw  the provider under the wrapper
 * @param {(node: object) => boolean} options.isFile  a stored file (not a folder) of the mock
 */
async function storyOnEncrypted({ server, registryId, makeRaw, isFile }) {
  const key = await deriveKey("story passphrase", new Uint8Array(16), 1000);
  registerProvider(registryId, () => withEncryption(makeRaw(), { getKey: async () => key }));
  setActiveProviderId(registryId);

  // Every file is sealed under its path, as the wrapper does
  const seal = async (path, value) =>
    encryptBytes(key, new TextEncoder().encode(JSON.stringify(value)), {
      context: syncPathContext(path),
    });
  const facade = {
    requests: server.requests,
    files: {
      get: async (path) => {
        const raw = server.bytesOf(path);
        if (!raw) return undefined;
        return {
          content: new TextDecoder().decode(
            await decryptBytes(key, raw, { context: syncPathContext(path) }),
          ),
          etag: server.files.get(path).etag,
        };
      },
      delete: (path) => server.files.delete(path),
    },
    async seedNotebook(id, { title = "Notebook", modified = Date.now(), ...rest } = {}) {
      server.seedFolder(`/NoteBerg/notebooks/${id}/notes`);
      const path = `/NoteBerg/notebooks/${id}/_notebook.json`;
      server.seed(path, await seal(path, { id, title, modified, ...rest }));
    },
    async seedNote(notebookId, note) {
      const dir = notebookId ? `/NoteBerg/notebooks/${notebookId}/notes` : "/NoteBerg/quickNotes";
      server.seedFolder(dir);
      server.seed(`${dir}/${note.id}.json`, await seal(`${dir}/${note.id}.json`, note));
    },
    async seedTombstone(notebookId, tombstone) {
      const path = notebookId
        ? `/NoteBerg/notebooks/${notebookId}/_tombstones.json`
        : "/NoteBerg/notebooks/_tombstones.json";
      server.seed(path, await seal(path, tombstone));
    },
  };
  const steps = await runStory({ newServer: () => facade, fullSync, hasRemoteChanges });
  // Nothing readable was ever stored
  const stored = [...server.nodes.values()].filter(isFile);
  expect(stored.length).toBeGreaterThan(0);
  for (const node of stored) {
    expect(new TextDecoder("latin1").decode(node.bytes.slice(0, 4))).toBe("NBE1");
  }
  return steps;
}

async function storyOnEncryptedOneDrive() {
  const { server, http, tokenStore } = await signedInOneDrive(fetch);
  return storyOnEncrypted({
    server,
    registryId: "onedrive",
    makeRaw: () => createOneDriveProvider({ http, tokenStore, retryDelayMs: 0 }),
    isFile: (n) => !n.isFolder,
  });
}

// ─── Google Drive ────────────────────────────────────────────────────────────

/** @param {{ plain?: boolean }} [options]  plain: a folder set up without encryption (its marker is in it) */
async function storyOnGoogleDrive({ plain = false } = {}) {
  const { server, http, tokenStore } = await signedInGoogleDrive(fetch);
  if (plain) server.seed(PLAIN_MARKER_PATH, '{"format":"plain","version":1}');
  registerProvider("googledrive", () => {
    const raw = createDriveProvider({ http, tokenStore, retryDelayMs: 0 });
    return plain ? withPlainFolder(raw) : raw;
  });
  setActiveProviderId("googledrive");
  const steps = await runStory({ newServer: () => server, fullSync, hasRemoteChanges });
  if (plain) {
    // The folder's own file was neither taken for a note nor touched
    expect(server.files.get(PLAIN_MARKER_PATH)).toBeTruthy();
    expect(new TextDecoder().decode(server.bytesOf(PLAIN_MARKER_PATH))).toBe(
      '{"format":"plain","version":1}',
    );
  }
  return steps;
}

async function storyOnEncryptedGoogleDrive() {
  const { server, http, tokenStore } = await signedInGoogleDrive(fetch);
  return storyOnEncrypted({
    server,
    registryId: "googledrive",
    makeRaw: () => createDriveProvider({ http, tokenStore, retryDelayMs: 0 }),
    isFile: (n) => n.gone === null && !n.isRoot && n.mimeType !== FOLDER_MIME,
  });
}

describe("one sync story, six providers", () => {
  it("gives the same outcome at every step", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    const memory = await storyOnMemory();

    expect(memory.map((s) => s.step)).toEqual(nextcloud.map((s) => s.step));
    for (let i = 0; i < nextcloud.length; i++) {
      expect(memory[i].summary, `step "${nextcloud[i].step}"`).toEqual(nextcloud[i].summary);
    }
  });

  it("gives the same outcome at every step on OneDrive (Graph mock) as on Nextcloud", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    const onedrive = await storyOnOneDrive();

    expect(onedrive.map((s) => s.step)).toEqual(nextcloud.map((s) => s.step));
    for (let i = 0; i < nextcloud.length; i++) {
      expect(onedrive[i].summary, `step "${nextcloud[i].step}"`).toEqual(nextcloud[i].summary);
    }
  });

  it("gives the same outcome at every step on a OneDrive folder set up without encryption", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    const plain = await storyOnOneDrive({ plain: true });

    expect(plain.map((s) => s.step)).toEqual(nextcloud.map((s) => s.step));
    for (let i = 0; i < nextcloud.length; i++) {
      expect(plain[i].summary, `step "${nextcloud[i].step}"`).toEqual(nextcloud[i].summary);
    }
  });

  it("gives the same outcome at every step through encryption over OneDrive, and stores only ciphertext", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    const encrypted = await storyOnEncryptedOneDrive();

    expect(encrypted.map((s) => s.step)).toEqual(nextcloud.map((s) => s.step));
    for (let i = 0; i < nextcloud.length; i++) {
      expect(encrypted[i].summary, `step "${nextcloud[i].step}"`).toEqual(nextcloud[i].summary);
    }
  });

  it("gives the same outcome at every step on Google Drive (Drive mock) as on Nextcloud", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    const google = await storyOnGoogleDrive();

    expect(google.map((s) => s.step)).toEqual(nextcloud.map((s) => s.step));
    for (let i = 0; i < nextcloud.length; i++) {
      expect(google[i].summary, `step "${nextcloud[i].step}"`).toEqual(nextcloud[i].summary);
    }
  });

  it("gives the same outcome at every step on a Google Drive folder set up without encryption", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    const plain = await storyOnGoogleDrive({ plain: true });

    expect(plain.map((s) => s.step)).toEqual(nextcloud.map((s) => s.step));
    for (let i = 0; i < nextcloud.length; i++) {
      expect(plain[i].summary, `step "${nextcloud[i].step}"`).toEqual(nextcloud[i].summary);
    }
  });

  it("gives the same outcome at every step through encryption over Google Drive, and stores only ciphertext", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    const encrypted = await storyOnEncryptedGoogleDrive();

    expect(encrypted.map((s) => s.step)).toEqual(nextcloud.map((s) => s.step));
    for (let i = 0; i < nextcloud.length; i++) {
      expect(encrypted[i].summary, `step "${nextcloud[i].step}"`).toEqual(nextcloud[i].summary);
    }
  });

  it("notices a provider that lists only part of the tree (so the comparison can fail)", async () => {
    const nextcloud = await storyOnNextcloud();
    resetRegistryForTests();
    // The recursive listing stops after the first level: the engine believes files are missing
    const broken = await storyOnMemory({ mutation: "listTreeFlat" });
    const differs = nextcloud.some(
      (step, i) => JSON.stringify(step.summary) !== JSON.stringify(broken[i]?.summary),
    );
    expect(differs).toBe(true);
  });
});

describe("sync progress through the story", () => {
  /** The phases the engine reported, with their sizes, and every time a count broke its rule. */
  async function progressOf(story) {
    const phases = [];
    const broken = [];
    beginSyncProgress();
    const off = onSyncProgress((p) => {
      if (!p.active) return;
      const key = `${p.phase}:${p.total}`;
      if (phases.at(-1) !== key) phases.push(key);
      if (p.done > p.total || (p.percent !== null && (p.percent < 0 || p.percent > 100))) {
        broken.push(p);
      }
    });
    try {
      await story();
    } finally {
      off();
      endSyncProgress();
    }
    return { phases, broken };
  }

  it("reports the same phases and sizes on every provider, and never counts beyond a plan", async () => {
    const nextcloud = await progressOf(storyOnNextcloud);
    resetRegistryForTests();
    const memory = await progressOf(storyOnMemory);
    resetRegistryForTests();
    const onedrive = await progressOf(storyOnOneDrive);
    resetRegistryForTests();
    const google = await progressOf(storyOnGoogleDrive);

    expect(nextcloud.broken).toEqual([]);
    expect(memory.phases).toEqual(nextcloud.phases);
    expect(onedrive.phases).toEqual(nextcloud.phases);
    expect(google.phases).toEqual(nextcloud.phases);
    // The first sync uploads a notebook and three notes; a later one downloads what another device wrote
    expect(nextcloud.phases).toContain("uploading:4");
    expect(
      nextcloud.phases.some((p) => p.startsWith("downloading:") && p !== "downloading:0"),
    ).toBe(true);
  });
});

describe("a sync with nothing to do on Google Drive", () => {
  it("is one request: the listing of the whole app data folder, from which the engine's folder checks are answered", async () => {
    const steps = await storyOnGoogleDrive();
    const idle = steps.find((s) => s.step === "second sync finds nothing to do");
    expect(idle.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /drive/v3/files"]);
  });
});

describe("a sync with nothing to do on OneDrive", () => {
  it("asks OneDrive once, for the listing: the folders the engine checks come from it", async () => {
    const steps = await storyOnOneDrive();
    const idle = steps.find((s) => s.step === "second sync finds nothing to do");
    expect(idle.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /v1.0/me/drive/special/approot/delta",
    ]);
  });
});
