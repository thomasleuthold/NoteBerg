/**
 * Shared pure utilities for sync providers and contract/fixture helpers.
 */

/** Run `fn` over `items` in sequential batches of `batchSize`, ticking `onItemDone` per item. */
export async function runInBatches(items, batchSize, fn, onItemDone = null) {
  const results = [];
  const run = onItemDone
    ? async (item) => {
        try {
          return await fn(item);
        } finally {
          onItemDone();
        }
      }
    : fn;
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map(run));
    results.push(...batchResults);
  }
  return results;
}

/** Read a Blob into a Uint8Array, using FileReader as fallback where Blob#arrayBuffer is absent. */
export async function blobBytes(blob) {
  if (typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

/** Encode bytes to standard Base64. */
export function bytesToBase64(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** Encode bytes to unpadded URL-safe Base64 (RFC 7636). */
export function base64url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Strip a trailing slash from any path longer than "/". */
export const trimSlash = (path) =>
  path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
