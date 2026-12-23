/**
 * src/modules/localEncryption.test.js
 * Switching local encryption on and off, and resetting the master password:
 * what is stored must follow the setting, also across an interrupted run.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({}));
vi.mock("./storage.js", () => ({
  convertFileEncryption: vi.fn(async (id) => env.convert("file", id)),
  convertNoteEncryption: vi.fn(async (id) => env.convert("note", id)),
  convertNotebookEncryption: vi.fn(async (id) => env.convert("notebook", id)),
  deleteUnreadableFiles: vi.fn(async () => void env.log.push("delete unreadable files")),
  getRecognitionJobs: vi.fn(async () => [{ id: "job" }]),
  getSetting: vi.fn(async (key) => env.settings.get(key) ?? null),
  isLocalEncryptionEnabled: async () => env.settings.get("encrypt_local_data") ?? false,
  listStoredFileIds: async () => ["f1", "f2"],
  listStoredNoteIds: async () => ["n1"],
  listStoredNotebookIds: async () => ["nb1"],
  saveRecognitionJob: vi.fn(async (job) => void env.log.push(`job ${job.id}`)),
  setSetting: vi.fn(async (key, value) => void env.settings.set(key, value)),
}));
vi.mock("./masterPassword.js", () => ({
  autoUnlockFromKeyring: vi.fn(async () => {
    env.unlocked = env.keyring;
    return env.keyring;
  }),
  clearMasterPassword: vi.fn(async () => {
    env.log.push("clear password");
    env.unlocked = false;
    env.settings.set("encrypt_local_data", false);
  }),
  isAppUnlocked: () => env.unlocked,
  isMasterPasswordSet: async () => env.passwordSet,
}));
vi.mock("./mcpAuditLog.js", () => ({
  convertAuditLogEncryption: vi.fn(async () => {
    await env.convert("mcp", "log");
    return { converted: 1, unreadable: 0 };
  }),
}));
vi.mock("./search/pdfText.js", () => ({
  clearPdfText: vi.fn(async () => void env.log.push("clear pdf text")),
}));
vi.mock("./search/pdfTextIndexer.js", () => ({
  holdPdfTextIndexer: () => {
    env.holds++;
    return () => env.holds--;
  },
}));

let localEncryption;
let password;
const APPLIED = "local_encryption_applied";
/** What is stored, in the order it is converted. */
const EVERYTHING = ["note n1", "notebook nb1", "job job", "mcp log", "file f1", "file f2"];
const converted = () => env.log.filter((entry) => /^(note|file|job|mcp)/.test(entry));

beforeEach(async () => {
  Object.assign(env, {
    settings: new Map(),
    log: [],
    holds: 0,
    unlocked: true,
    keyring: true,
    passwordSet: true,
    convert: async (kind, id) => {
      env.log.push(`${kind} ${id}`);
      return "converted";
    },
  });
  vi.resetModules();
  vi.clearAllMocks();
  localEncryption = await import("./localEncryption.js");
  password = await import("./masterPassword.js");
});

describe("applyLocalEncryption", () => {
  it("converts notes, notebooks, recognition jobs, the MCP log and files once after an update with encryption on", async () => {
    env.settings.set("encrypt_local_data", true); // on for long, files never encrypted
    await localEncryption.applyLocalEncryption();
    expect(converted()).toEqual(EVERYTHING);
    expect(env.settings.get(APPLIED)).toBe(true);

    env.log.length = 0;
    await localEncryption.applyLocalEncryption();
    expect(converted()).toEqual([]);
  });

  it("does nothing for someone who never used a master password", async () => {
    env.passwordSet = false;
    env.unlocked = false;
    await localEncryption.applyLocalEncryption();
    expect(converted()).toEqual([]);
    expect(env.settings.get(APPLIED)).toBe(false);
  });

  it("goes on after a record that failed, and tries again at the next start", async () => {
    env.settings.set("encrypt_local_data", true);
    const convert = env.convert;
    env.convert = async (kind, id) => {
      if (id === "f1") throw new Error("disk full");
      return convert(kind, id);
    };
    await localEncryption.applyLocalEncryption();
    expect(converted()).toContain("file f2");
    expect(env.settings.get(APPLIED)).toBeUndefined();

    env.convert = convert;
    await localEncryption.applyLocalEncryption();
    expect(env.settings.get(APPLIED)).toBe(true);
  });

  it("does not retry forever what can no longer be read", async () => {
    env.settings.set("encrypt_local_data", false);
    env.convert = async () => "unreadable";
    await localEncryption.applyLocalEncryption();
    expect(env.settings.get(APPLIED)).toBe(false);
  });

  it("finishes switching off after a restart: the key comes from the keychain", async () => {
    env.settings.set("encrypt_local_data", false);
    env.settings.set(APPLIED, true);
    env.unlocked = false;
    await localEncryption.applyLocalEncryption();
    expect(password.autoUnlockFromKeyring).toHaveBeenCalled();
    expect(converted()).toEqual(EVERYTHING);
    expect(env.settings.get(APPLIED)).toBe(false);
  });

  it("leaves everything as it is while the key is not available", async () => {
    env.settings.set("encrypt_local_data", false);
    env.settings.set(APPLIED, true);
    env.unlocked = false;
    env.keyring = false;
    await localEncryption.applyLocalEncryption();
    expect(converted()).toEqual([]);
    expect(env.settings.get(APPLIED)).toBe(true);
  });
});

describe("setLocalEncryption", () => {
  it("switches, drops the stored PDF text and converts what is stored", async () => {
    await localEncryption.setLocalEncryption(true);
    expect(env.settings.get("encrypt_local_data")).toBe(true);
    await localEncryption.applyLocalEncryption(); // joins the run in progress
    expect(env.log[0]).toBe("clear pdf text");
    expect(converted()).toEqual(EVERYTHING);
    expect(env.holds).toBe(0);
  });

  it("starts over when switched back during the conversion", async () => {
    env.settings.set(APPLIED, false);
    const seen = [];
    env.convert = async (kind, id) => {
      seen.push(`${kind} ${id} ${env.settings.get("encrypt_local_data")}`);
      if (seen.length === 1) await localEncryption.setLocalEncryption(false);
      return "converted";
    };
    await localEncryption.setLocalEncryption(true);
    await localEncryption.applyLocalEncryption();
    expect(seen).toContain("note n1 false");
    expect(seen).toContain("file f2 false");
    expect(env.settings.get(APPLIED)).toBe(false);
  });
});

describe("resetMasterPassword", () => {
  beforeEach(() => {
    env.settings.set("encrypt_local_data", true);
    env.settings.set(APPLIED, true);
  });

  it("decrypts what is stored before the key is gone", async () => {
    await localEncryption.resetMasterPassword();
    expect(converted()).toEqual(EVERYTHING);
    expect(env.log.indexOf("clear password")).toBeGreaterThan(env.log.indexOf("file f2"));
    expect(env.log.at(-1)).toBe("delete unreadable files");
    expect(env.settings.get(APPLIED)).toBe(false);
  });

  it("keeps the password when something could not be decrypted for another reason", async () => {
    env.convert = async () => {
      throw new Error("disk full");
    };
    await expect(localEncryption.resetMasterPassword()).rejects.toThrow();
    expect(password.clearMasterPassword).not.toHaveBeenCalled();
    expect(env.log).not.toContain("delete unreadable files");
    expect(env.settings.get("encrypt_local_data")).toBe(true);
  });

  it("without the password: clears it, and the files nobody can open any more", async () => {
    env.unlocked = false;
    env.keyring = false;
    await localEncryption.resetMasterPassword();
    expect(converted()).toEqual([]);
    expect(env.log).toEqual(["clear password", "clear pdf text", "delete unreadable files"]);
  });
});
