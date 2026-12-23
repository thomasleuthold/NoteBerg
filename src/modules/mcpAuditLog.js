/**
 * MCP Access Log.
 *
 * A durable, capped, restart-surviving audit trail of MCP tool calls —
 * deliberately separate from utils/logger.js (the in-app debug logger), which
 * is unfit for this purpose: in-memory only (nothing survives a restart),
 * capped at 1000 entries with silent oldest-first eviction, JS-only by
 * explicit design (Rust logs never reach it), and casually user-clearable.
 * See documentation/mcp_design.md §2 and roadmap/mcp/PLAN.md Phase 5 for the
 * full rationale.
 *
 * Owns its own dedicated IndexedDB database (not a new object store in
 * storage.js's shared schema) — keeps this fully within MCP-owned files per
 * the containment rule in PLAN.md, independent of note-data versioning.
 *
 * Logs *what was called and with what arguments*, never fetched note
 * content/images/strokes — that's the audit-relevant fact, not the payload.
 *
 * With local encryption on, the arguments (a search's words, a note's id) and the
 * error text are stored encrypted, like a note's content: they tell what the
 * notes are about. Tool, time, token name, outcome and duration stay readable.
 * A call logged while the app is locked keeps no arguments at all.
 */

import { openDB } from "idb";
import { getSetting, isLocalEncryptionEnabled, setSetting } from "./storage.js";

const DB_NAME = "NoteBergMcpLog";
const DB_VERSION = 1;
const STORE_NAME = "entries";

// User-chosen cap: a simple count limit (oldest evicted first), not
// age-based retention — deliberately simpler, with the size ceiling as the
// primary safeguard against unbounded growth.
const MAX_ENTRIES = 15000;

const AUDIT_LOG_ENABLED_KEY = "mcp_audit_log_enabled";

let dbPromise = null;

function getDb() {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(database) {
        if (!database.objectStoreNames.contains(STORE_NAME)) {
          const store = database.createObjectStore(STORE_NAME, {
            keyPath: "id",
            autoIncrement: true,
          });
          store.createIndex("timestamp", "timestamp");
        }
      },
    });
  }
  return dbPromise;
}

/** Audit logging defaults to on — an audit trail that's off by default defeats its own purpose. */
export async function isAuditLogEnabled() {
  return (await getSetting(AUDIT_LOG_ENABLED_KEY)) ?? true;
}

export async function setAuditLogEnabled(enabled) {
  await setSetting(AUDIT_LOG_ENABLED_KEY, enabled);
}

/**
 * Record one MCP tool call. A no-op when audit logging is disabled — existing
 * entries are left untouched (disabling logging and clearing history are two
 * separate, deliberate actions). tokenName is a plain string copy of the
 * authenticating token's name at call time, not a foreign key into the token
 * list — so history stays attributable even after that token is later
 * revoked or renamed (see DESIGN.md §2a).
 * @param {{tool: string, arguments: object, tokenName?: string|null, ok: boolean, errorMessage?: string, durationMs: number}} entry
 */
export async function appendAuditEntry({
  tool,
  arguments: args,
  tokenName,
  ok,
  errorMessage,
  durationMs,
}) {
  if (!(await isAuditLogEnabled())) return;

  const db = await getDb();
  const entry = {
    timestamp: Date.now(),
    tool,
    arguments: args ?? {},
    tokenName: tokenName ?? null,
    ok,
    errorMessage: errorMessage ?? null,
    durationMs,
  };
  let record = entry;
  if (await isLocalEncryptionEnabled()) {
    const key = await currentKey();
    record = key ? await seal(entry, key) : { ...entry, arguments: null, errorMessage: null };
  }
  await db.add(STORE_NAME, record);

  await enforceCap(db);
}

/** The encryption key, or null while the app is locked. */
async function currentKey() {
  const { getEncryptionKey, isAppUnlocked } = await import("./masterPassword.js");
  return isAppUnlocked() ? getEncryptionKey() : null;
}

async function seal(entry, key) {
  const { encryptObject } = await import("./encryption.js");
  const { arguments: args, errorMessage, ...readable } = entry;
  return { ...readable, sealed: await encryptObject({ arguments: args, errorMessage }, key) };
}

/** @throws when it cannot be decrypted */
async function unseal(record) {
  const { decryptObject } = await import("./encryption.js");
  const { getEncryptionKey } = await import("./masterPassword.js");
  const { sealed, ...readable } = record;
  return { ...readable, ...(await decryptObject(sealed, getEncryptionKey())) };
}

/** An entry as the log shows it: without its arguments if they cannot be decrypted. */
async function open(record) {
  if (!record.sealed) return record;
  try {
    return await unseal(record);
  } catch {
    const { sealed: _sealed, ...readable } = record;
    return { ...readable, arguments: null, errorMessage: null };
  }
}

/**
 * Bring every logged entry in line with the local encryption setting.
 * @returns {Promise<{converted: number, unreadable: number}>}
 * @throws when encryption is on and the app is locked
 */
export async function convertAuditLogEncryption() {
  const enabled = await isLocalEncryptionEnabled();
  const db = await getDb();
  const records = await db.getAll(STORE_NAME);
  const toSeal = enabled && records.some((r) => !r.sealed && r.arguments);
  const key = toSeal ? await currentKey() : null;
  if (toSeal && !key) throw new Error("Cannot encrypt the MCP access log - app is locked");

  let converted = 0;
  let unreadable = 0;
  for (const record of records) {
    let next = null;
    if (enabled && !record.sealed && record.arguments) next = await seal(record, key);
    if (!enabled && record.sealed) {
      try {
        next = await unseal(record);
      } catch {
        unreadable++;
      }
    }
    if (!next) continue;
    await db.put(STORE_NAME, next);
    converted++;
  }
  return { converted, unreadable };
}

/**
 * Evict oldest entries once the cap is exceeded. Runs after each append
 * rather than only periodically — call volume for a personal MCP tool log is
 * low enough that this is cheap, and it keeps the store's size bounded at all
 * times rather than allowing bursts past the cap between maintenance runs.
 */
async function enforceCap(db) {
  const count = await db.count(STORE_NAME);
  if (count <= MAX_ENTRIES) return;

  const overflow = count - MAX_ENTRIES;
  const tx = db.transaction(STORE_NAME, "readwrite");
  let cursor = await tx.store.index("timestamp").openCursor();
  let deleted = 0;
  while (cursor && deleted < overflow) {
    await cursor.delete();
    deleted++;
    cursor = await cursor.continue();
  }
  await tx.done;
}

/**
 * Most recent entries first, paginated. The store is capped at MAX_ENTRIES
 * small structured records (no note content/images), so pulling the whole
 * index and slicing in memory is simpler than cursor-based IndexedDB
 * pagination and cheap enough at this scale.
 * @param {number} limit - Page size.
 * @param {number} offset - Number of (newest-first) entries to skip.
 */
export async function getRecentAuditEntries(limit = 50, offset = 0) {
  const db = await getDb();
  const all = await db.getAllFromIndex(STORE_NAME, "timestamp");
  return Promise.all(
    all
      .reverse()
      .slice(offset, offset + limit)
      .map(open),
  );
}

export async function getAuditEntryCount() {
  const db = await getDb();
  return db.count(STORE_NAME);
}

/** Explicit, separate action from disabling logging — clears all recorded history. */
export async function clearAuditLog() {
  const db = await getDb();
  await db.clear(STORE_NAME);
}
