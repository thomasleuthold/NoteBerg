/**
 * Switching local encryption and resetting the master password from the settings:
 * both go through localEncryption.js, which converts what is already stored.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({}));
vi.mock("../i18n/index.js", () => ({
  t: (key) => key,
  changeLanguage: async () => {},
  getCurrentLanguage: () => "en",
}));
vi.mock("../modules/storage.js", () => ({
  getSetting: async (key) => (key === "encrypt_local_data" ? env.enabled : null),
  setSetting: vi.fn(async () => {}),
  purgeLocalData: vi.fn(async () => {}),
  getStorageStats: async () => ({ notebookCount: 1, noteCount: 3, quickNoteCount: 1 }),
  getFileStats: async () => ({ count: 2, bytes: 4096 }),
}));
vi.mock("../modules/masterPassword.js", () => ({
  isMasterPasswordSet: async () => env.passwordSet,
  isAppUnlocked: () => env.unlocked,
  autoUnlockFromKeyring: vi.fn(async () => env.keyring),
}));
vi.mock("../modules/localEncryption.js", () => ({
  setLocalEncryption: vi.fn(async (on) => void env.log.push(`switch ${on}`)),
  resetMasterPassword: vi.fn(async () => {
    env.log.push("reset");
    if (env.resetError) throw env.resetError;
  }),
}));
vi.mock("../modules/secureStorage.js", async (importOriginal) => ({
  ...(await importOriginal()),
  deleteSecureCredential: vi.fn(async (name) => void env.log.push(`forget ${name}`)),
}));
vi.mock("./masterPasswordModals.js", () => ({
  showMasterPasswordSetup: vi.fn(({ onSuccess }) => onSuccess()),
  showAppUnlock: vi.fn(({ onSuccess }) => {
    env.log.push("asked for password");
    onSuccess();
  }),
}));
vi.mock("./modals.js", async (importOriginal) => ({
  ...(await importOriginal()),
  showAlertDialog: vi.fn(async (_title, message) => void env.log.push(message)),
  showConfirmDialog: vi.fn(async () => true),
}));

import { renderSettings } from "./settingsMode.js";

async function open() {
  const container = document.createElement("div");
  await renderSettings(container);
  return container;
}
async function toggle(on) {
  const box = (await open()).querySelector("#encrypt-local-toggle");
  box.checked = on;
  box.dispatchEvent(new Event("change"));
}

beforeEach(() => {
  Object.assign(env, {
    enabled: false,
    passwordSet: true,
    unlocked: true,
    keyring: true,
    resetError: null,
    log: [],
  });
});

describe("the local encryption switch", () => {
  it("switches on after the first master password was set up", async () => {
    env.passwordSet = false;
    await toggle(true);
    await vi.waitFor(() =>
      expect(env.log).toEqual(["switch true", "settings.encryption.enabledLocalMsg"]),
    );
  });

  it("switches off", async () => {
    env.enabled = true;
    await toggle(false);
    await vi.waitFor(() =>
      expect(env.log).toEqual(["switch false", "settings.encryption.disabledLocalMsg"]),
    );
  });

  // After a start with encryption off the app holds no key: nothing could be saved
  it("takes the key from the keychain when switched on again", async () => {
    env.unlocked = false;
    await toggle(true);
    await vi.waitFor(() => expect(env.log[0]).toBe("switch true"));
  });

  it("asks for the password when the keychain does not have it", async () => {
    env.unlocked = false;
    env.keyring = false;
    await toggle(true);
    await vi.waitFor(() =>
      expect(env.log.slice(0, 2)).toEqual(["asked for password", "switch true"]),
    );
  });
});

describe("resetting the master password", () => {
  const reset = async () => (await open()).querySelector("#reset-master-password-btn").click();

  it("forgets the password in the keychain only after the data was decrypted", async () => {
    await reset();
    await vi.waitFor(() =>
      expect(env.log.slice(0, 2)).toEqual(["reset", "forget master_password"]),
    );
  });

  it("keeps it when decrypting failed", async () => {
    env.resetError = new Error("disk full");
    await reset();
    await vi.waitFor(() => expect(env.log).toHaveLength(2));
    expect(env.log).not.toContain("forget master_password");
  });
});
