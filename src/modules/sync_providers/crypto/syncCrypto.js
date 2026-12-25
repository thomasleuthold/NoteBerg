/**
 * Encryption of what is synced to a provider that must not be able to read it.
 *
 * Key: PBKDF2-HMAC-SHA256 of a passphrase and a random salt, 256 bits, used with
 * AES-GCM. The passphrase is never stored; the derived key is kept in the OS
 * keystore by the key manager.
 *
 * Format "NBE1" (a file is processed one chunk at a time to avoid a duplicate
 * whole-file ArrayBuffer copy during WebCrypto, while the output Blob assembles
 * the processed chunks for persistence):
 *
 *   header, 16 bytes:  "NBE1" | chunk size (uint32, big endian) | prefix (8 random bytes)
 *   then, per chunk:   AES-256-GCM ciphertext of up to `chunk size` bytes + 16-byte tag
 *
 *   IV  of chunk i:  prefix | i (uint32, big endian)                  12 bytes
 *   AAD of chunk i:  header | i (uint32, big endian) | final (1 byte) | context
 *
 * `final` is 1 for the last chunk of the file and 0 otherwise. That binds each
 * chunk to its position and to being the end, so dropping chunks off the end,
 * repeating one or moving one is detected, not just a changed byte. A file always
 * has at least one chunk (an empty file is one empty chunk). Chunk boundaries
 * follow from the file length, so every chunk but the last is exactly
 * `chunk size` + 16 bytes.
 *
 * `context` is the UTF-8 of an optional string that names where the data belongs
 * (empty when none is given: the AAD is then the 21 bytes above). What is synced
 * passes the file's path (syncPathContext), so a provider that holds the data
 * cannot swap one file for another: the swapped file no longer decrypts. It can
 * still put back an older version of the SAME file, which has the same path; that
 * is not detected here.
 */

import { blobBytes, bytesToBase64 as toBase64 } from "../utils.js";

export const DEFAULT_CHUNK_SIZE = 1024 * 1024;
export const DEFAULT_ITERATIONS = 600_000;

const MAGIC = [0x4e, 0x42, 0x45, 0x31]; // "NBE1"
const HEADER = 16;
const TAG = 16;
const KEY_CHECK_TEXT = "noteberg-sync-key-check";

export class CryptoError extends Error {
  /**
   * @param {"not_encrypted"|"decrypt_failed"|"wrong_passphrase"|"unsupported"|"key_missing"|"folder_changed"|string} code
   *   (the key manager adds already_set_up, folder_not_empty, no_keycheck, not_plain)
   */
  constructor(code, message) {
    super(message);
    this.name = "CryptoError";
    this.code = code;
  }
}

// ─── small helpers ───────────────────────────────────────────────────────────
const subtle = () => globalThis.crypto.subtle;

function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function uint32(n) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function chunkParams(header, index, isFinal, context) {
  const prefix = header.slice(8, 16);
  const iv = concat(prefix, uint32(index));
  const additionalData = concat(header, uint32(index), Uint8Array.of(isFinal ? 1 : 0), context);
  return { name: "AES-GCM", iv, additionalData, tagLength: 128 };
}

const contextBytes = (context) => new TextEncoder().encode(context ?? "");

/**
 * The context a synced file is encrypted under: its path, in a form that is the same
 * whether the engine built the path (a write) or a provider's listing did (a read).
 * Case is dropped (OneDrive does not keep two names apart that differ only in case),
 * Unicode is NFC, and repeated or trailing slashes do not count.
 */
export function syncPathContext(path) {
  let normal = String(path).normalize("NFC").toLowerCase().replace(/\/+/g, "/");
  if (!normal.startsWith("/")) normal = `/${normal}`;
  if (normal.length > 1 && normal.endsWith("/")) normal = normal.slice(0, -1);
  return `noteberg-sync:${normal}`;
}

function readHeader(bytes) {
  if (bytes.length < HEADER || MAGIC.some((b, i) => bytes[i] !== b)) {
    throw new CryptoError("not_encrypted", "The data is not in the encrypted format");
  }
  const header = bytes.slice(0, HEADER);
  const chunkSize = new DataView(header.buffer).getUint32(4);
  if (chunkSize === 0) throw new CryptoError("decrypt_failed", "The data is damaged");
  return { header, chunkSize };
}

// ─── keys ────────────────────────────────────────────────────────────────────
/** @returns {Promise<CryptoKey>} an AES-GCM key from a passphrase (extractable, to keep it in the keystore) */
export async function deriveKey(passphrase, salt, iterations = DEFAULT_ITERATIONS) {
  const material = await subtle().importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle().deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"],
  );
}

export async function exportKey(key) {
  return toBase64(new Uint8Array(await subtle().exportKey("raw", key)));
}

export function importKey(base64) {
  return subtle().importKey("raw", fromBase64(base64), { name: "AES-GCM" }, true, [
    "encrypt",
    "decrypt",
  ]);
}

// ─── bytes ───────────────────────────────────────────────────────────────────
/**
 * @param {CryptoKey} key
 * @param {Uint8Array} bytes
 * @param {{ chunkSize?: number, prefix?: Uint8Array, context?: string }} [options]  `prefix` is for
 *   tests; it is random otherwise. `context`: see the format above; decrypt with the same one.
 */
export async function encryptBytes(
  key,
  bytes,
  { chunkSize = DEFAULT_CHUNK_SIZE, prefix, context } = {},
) {
  const ctx = contextBytes(context);
  const header = concat(
    Uint8Array.from(MAGIC),
    uint32(chunkSize),
    prefix ?? globalThis.crypto.getRandomValues(new Uint8Array(8)),
  );
  const chunks = Math.max(1, Math.ceil(bytes.length / chunkSize));
  const parts = [header];
  for (let i = 0; i < chunks; i++) {
    const plain = bytes.slice(i * chunkSize, (i + 1) * chunkSize);
    const sealed = await subtle().encrypt(
      chunkParams(header, i, i === chunks - 1, ctx),
      key,
      plain,
    );
    parts.push(new Uint8Array(sealed));
  }
  return concat(...parts);
}

/** @throws {CryptoError} not_encrypted, or decrypt_failed for a wrong key, another context, or damaged or cut data */
export async function decryptBytes(key, bytes, { context } = {}) {
  const ctx = contextBytes(context);
  const { header, chunkSize } = readHeader(bytes);
  const body = bytes.length - HEADER;
  const full = chunkSize + TAG;
  const chunks = Math.ceil(body / full);
  const lastLength = body - (chunks - 1) * full;
  if (chunks < 1 || lastLength < TAG)
    throw new CryptoError("decrypt_failed", "The data is damaged");
  const parts = [];
  for (let i = 0; i < chunks; i++) {
    const start = HEADER + i * full;
    const sealed = bytes.slice(start, start + full);
    try {
      parts.push(
        new Uint8Array(
          await subtle().decrypt(chunkParams(header, i, i === chunks - 1, ctx), key, sealed),
        ),
      );
    } catch {
      throw new CryptoError("decrypt_failed", "Wrong key, or the data was changed");
    }
  }
  return concat(...parts);
}

// ─── blobs (media, PDFs): chunk by chunk to avoid full-input ArrayBuffer copies (output Blob holds parts) ─
/** @returns {Promise<Blob>} */
export async function encryptBlob(key, blob, { chunkSize = DEFAULT_CHUNK_SIZE, context } = {}) {
  const ctx = contextBytes(context);
  const header = concat(
    Uint8Array.from(MAGIC),
    uint32(chunkSize),
    globalThis.crypto.getRandomValues(new Uint8Array(8)),
  );
  const chunks = Math.max(1, Math.ceil(blob.size / chunkSize));
  // Each finished chunk goes into a Blob of its own, which the browser keeps outside
  // the JS heap: a 100 MB PDF must not need 100 MB of heap on a small tablet
  const parts = [header];
  for (let i = 0; i < chunks; i++) {
    const plain = await blobBytes(blob.slice(i * chunkSize, (i + 1) * chunkSize));
    parts.push(
      new Blob([await subtle().encrypt(chunkParams(header, i, i === chunks - 1, ctx), key, plain)]),
    );
  }
  const out = new Blob(parts, { type: "application/octet-stream" });
  parts.length = 0;
  return out;
}

/** @returns {Promise<Blob>} @throws {CryptoError} */
export async function decryptBlob(key, blob, { context } = {}) {
  const ctx = contextBytes(context);
  if (blob.size < HEADER)
    throw new CryptoError("not_encrypted", "The data is not in the encrypted format");
  const { header, chunkSize } = readHeader(await blobBytes(blob.slice(0, HEADER)));
  const body = blob.size - HEADER;
  const full = chunkSize + TAG;
  const chunks = Math.ceil(body / full);
  const lastLength = body - (chunks - 1) * full;
  if (chunks < 1 || lastLength < TAG)
    throw new CryptoError("decrypt_failed", "The data is damaged");
  const parts = [];
  for (let i = 0; i < chunks; i++) {
    const start = HEADER + i * full;
    const sealed = await blobBytes(blob.slice(start, start + full));
    try {
      parts.push(
        new Blob([
          await subtle().decrypt(chunkParams(header, i, i === chunks - 1, ctx), key, sealed),
        ]),
      );
    } catch {
      throw new CryptoError("decrypt_failed", "Wrong key, or the data was changed");
    }
  }
  const out = new Blob(parts);
  parts.length = 0;
  return out;
}

// ─── the key check ───────────────────────────────────────────────────────────
/**
 * What is stored next to the data (unencrypted) so that another device can check
 * a passphrase: the KDF parameters and a known text sealed with the key. It holds
 * neither the passphrase nor the key.
 * @returns {Promise<{ keycheck: object, key: CryptoKey }>}
 */
export async function createKeyCheck(passphrase, { iterations = DEFAULT_ITERATIONS } = {}) {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(passphrase, salt, iterations);
  const check = await encryptBytes(key, new TextEncoder().encode(KEY_CHECK_TEXT));
  return {
    key,
    keycheck: {
      v: 1,
      kdf: "PBKDF2-SHA256",
      iterations,
      salt: toBase64(salt),
      check: toBase64(check),
    },
  };
}

/** Is this the key the key check was made with? (false for a changed or unsupported key check, never an error) */
export async function keyMatchesKeyCheck(key, keycheck) {
  if (keycheck?.v !== 1 || typeof keycheck.check !== "string") return false;
  try {
    const known = await decryptBytes(key, fromBase64(keycheck.check));
    return new TextDecoder().decode(known) === KEY_CHECK_TEXT;
  } catch {
    return false;
  }
}

export const MAX_ITERATIONS = 5_000_000;
const MIN_SALT_BYTES = 16;

/** @returns {Promise<CryptoKey>} the key, when the passphrase is the right one @throws {CryptoError} wrong_passphrase | unsupported */
export async function verifyPassphrase(passphrase, keycheck) {
  if (
    keycheck?.v !== 1 ||
    keycheck.kdf !== "PBKDF2-SHA256" ||
    !Number.isInteger(keycheck.iterations) ||
    keycheck.iterations < 1 ||
    keycheck.iterations > MAX_ITERATIONS ||
    typeof keycheck.salt !== "string"
  ) {
    throw new CryptoError("unsupported", "This key check is from a newer version of the app");
  }
  let salt;
  try {
    salt = fromBase64(keycheck.salt);
  } catch {
    throw new CryptoError("unsupported", "This key check is from a newer version of the app");
  }
  if (salt.length < MIN_SALT_BYTES) {
    throw new CryptoError("unsupported", "This key check is from a newer version of the app");
  }
  const key = await deriveKey(passphrase, salt, keycheck.iterations);
  if (await keyMatchesKeyCheck(key, keycheck)) return key;
  throw new CryptoError("wrong_passphrase", "That is not the passphrase of this folder");
}
