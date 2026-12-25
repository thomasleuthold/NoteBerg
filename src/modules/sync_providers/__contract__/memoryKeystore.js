/**
 * In-memory keystore implementing `{ get, save, remove }` for sync provider tests.
 * Supports an optional character limit per entry (for testing chunked secrets).
 */
export function createMemoryKeystore({ maxChars = Number.POSITIVE_INFINITY } = {}) {
  const map = new Map();
  return {
    map,
    get: async (key) => map.get(key) ?? null,
    save: async (key, value) => {
      if (value.length > maxChars) throw new Error(`keystore: ${value.length} chars is too long`);
      map.set(key, value);
    },
    remove: async (key) => void map.delete(key),
  };
}
