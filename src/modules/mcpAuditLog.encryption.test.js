/**
 * The MCP access log with local encryption, with real cryptography: what was
 * asked (a search's words, a note's id) and the error text are the user's
 * business, encrypted like a note's content. Which tool, when, by which token
 * and whether it worked stay readable, as the log's list shows them.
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

const settings = vi.hoisted(() => new Map());
vi.mock("./storage.js", () => ({
  getSetting: async (key) => settings.get(key) ?? null,
  setSetting: async (key, value) => void settings.set(key, value),
  isLocalEncryptionEnabled: async () => settings.get("encrypt_local_data") === true,
}));

const newKey = () =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
const encryption = (on) => settings.set("encrypt_local_data", on);
const stored = () => idb.current.rows("NoteBergMcpLog", "entries");

const SEARCH = {
  tool: "search_notes",
  arguments: { query: "divorce lawyer" },
  tokenName: "Claude Desktop",
  ok: false,
  errorMessage: "No note about the divorce",
  durationMs: 7,
};

let log;
beforeEach(async () => {
  idb.current = createMemoryIdb();
  settings.clear();
  vault.key = await newKey();
  vi.resetModules();
  log = await import("./mcpAuditLog.js");
});

describe("MCP access log with local encryption", () => {
  it("stores what was asked and the error encrypted, and shows them as they were", async () => {
    encryption(true);
    await log.appendAuditEntry(SEARCH);

    expect(JSON.stringify(stored())).not.toContain("divorce");
    const [entry] = await log.getRecentAuditEntries();
    expect(entry).toMatchObject({
      tool: "search_notes",
      arguments: { query: "divorce lawyer" },
      tokenName: "Claude Desktop",
      ok: false,
      errorMessage: "No note about the divorce",
      durationMs: 7,
    });
  });

  it("keeps the tool, time, token and outcome readable for the list", async () => {
    encryption(true);
    await log.appendAuditEntry(SEARCH);
    expect(stored()[0]).toMatchObject({
      tool: "search_notes",
      tokenName: "Claude Desktop",
      ok: false,
    });
    expect(typeof stored()[0].timestamp).toBe("number");
  });

  it("logs a call while locked without what was asked, never readable", async () => {
    encryption(true);
    vault.key = null;
    await log.appendAuditEntry(SEARCH);

    expect(JSON.stringify(stored())).not.toContain("divorce");
    const [entry] = await log.getRecentAuditEntries();
    expect(entry).toMatchObject({ tool: "search_notes", arguments: null, errorMessage: null });
  });

  it("still lists an entry it cannot decrypt, without what was asked", async () => {
    encryption(true);
    await log.appendAuditEntry(SEARCH);
    vault.key = await newKey();

    const [entry] = await log.getRecentAuditEntries();
    expect(entry).toMatchObject({ tool: "search_notes", arguments: null, errorMessage: null });
  });

  it("stores entries as before without encryption", async () => {
    await log.appendAuditEntry(SEARCH);
    expect(stored()[0]).toMatchObject({
      arguments: { query: "divorce lawyer" },
      errorMessage: "No note about the divorce",
    });
  });

  it("converts the entries already logged when the setting changes, both ways", async () => {
    await log.appendAuditEntry(SEARCH);
    await log.appendAuditEntry({ ...SEARCH, ok: true, errorMessage: undefined });

    encryption(true);
    expect(await log.convertAuditLogEncryption()).toEqual({ converted: 2, unreadable: 0 });
    expect(JSON.stringify(stored())).not.toContain("divorce");
    expect(stored()).toHaveLength(2);
    expect(await log.convertAuditLogEncryption()).toEqual({ converted: 0, unreadable: 0 });

    encryption(false);
    expect(await log.convertAuditLogEncryption()).toEqual({ converted: 2, unreadable: 0 });
    expect(stored().map((e) => e.arguments)).toEqual([
      { query: "divorce lawyer" },
      { query: "divorce lawyer" },
    ]);
    expect((await log.getRecentAuditEntries())[1].errorMessage).toBe("No note about the divorce");
  });

  it("reports entries sealed with a lost key as unreadable and leaves them", async () => {
    encryption(true);
    await log.appendAuditEntry(SEARCH);
    vault.key = await newKey();
    encryption(false);
    expect(await log.convertAuditLogEncryption()).toEqual({ converted: 0, unreadable: 1 });
  });

  it("cannot encrypt existing entries while locked: it fails, and changes nothing", async () => {
    await log.appendAuditEntry(SEARCH);
    encryption(true);
    vault.key = null;
    await expect(log.convertAuditLogEncryption()).rejects.toThrow(/locked/);
    expect(stored()[0].arguments).toEqual({ query: "divorce lawyer" });
  });
});
