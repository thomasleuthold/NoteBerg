/**
 * Secrets longer than the OS keystore allows, split across several entries.
 *
 * Windows Credential Manager takes at most 2,560 bytes per secret (about 1,280
 * characters), and a Microsoft refresh token can be longer. A value is stored as
 * a small header entry under `key` (the number of parts) and the parts under
 * `key.1`, `key.2`, and so on. A value that fits stays a single plain entry.
 *
 * @param {{ get(key: string): Promise<string|null>,
 *           save(key: string, value: string): Promise<void>,
 *           remove(key: string): Promise<void> }} keystore
 * @param {{ chunkChars?: number }} [options]
 */
export function createChunkedSecrets(keystore, { chunkChars = 900 } = {}) {
  const HEADER = "chunked:";
  const partKey = (key, gen, i) => (gen ? `${key}.g${gen}.${i}` : `${key}.${i}`);

  function parseHeader(head) {
    if (typeof head !== "string" || !head.startsWith(HEADER)) return null;
    const spec = head.slice(HEADER.length);
    const match = /^(?:g([12]):)?(\d+)$/.exec(spec);
    if (!match) return { gen: null, parts: 0 };
    const gen = match[1] ? Number(match[1]) : null;
    const parts = Number.parseInt(match[2], 10);
    return { gen, parts: Number.isInteger(parts) && parts >= 1 ? parts : 0 };
  }

  async function removeParts(key, gen, count) {
    for (let i = 1; i <= count; i++) await keystore.remove(partKey(key, gen, i));
  }

  async function remove(key) {
    const parsed = parseHeader(await keystore.get(key));
    if (parsed && parsed.parts > 0) await removeParts(key, parsed.gen, parsed.parts);
    await keystore.remove(key);
  }

  return {
    async get(key) {
      const head = await keystore.get(key);
      if (head === null || head === undefined) return null;
      const parsed = parseHeader(head);
      if (!parsed) return head;
      if (parsed.parts < 1) return null;
      let value = "";
      for (let i = 1; i <= parsed.parts; i++) {
        const part = await keystore.get(partKey(key, parsed.gen, i));
        if (part === null || part === undefined) return null; // never a part of a secret
        value += part;
      }
      return value;
    },

    async save(key, value) {
      const old = parseHeader(await keystore.get(key));
      if (value.length <= chunkChars && !value.startsWith(HEADER)) {
        await keystore.save(key, value);
        if (old && old.parts > 0) await removeParts(key, old.gen, old.parts);
        return;
      }
      const parts = Math.ceil(value.length / chunkChars);
      const newGen = old?.gen === 1 ? 2 : 1;
      // Write new generation parts first, switch the header atomically, then drop old parts
      let written = 0;
      try {
        for (let i = 1; i <= parts; i++) {
          await keystore.save(
            partKey(key, newGen, i),
            value.slice((i - 1) * chunkChars, i * chunkChars),
          );
          written = i;
        }
        await keystore.save(key, `${HEADER}g${newGen}:${parts}`);
      } catch (error) {
        await removeParts(key, newGen, written).catch(() => {});
        throw error;
      }
      if (old && old.parts > 0) await removeParts(key, old.gen, old.parts);
    },

    remove,
  };
}
