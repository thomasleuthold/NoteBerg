/**
 * Black-box checks of what the app keeps in the browser: every IndexedDB
 * database and store, localStorage, sessionStorage, Cache Storage and the
 * origin-private file system. Used by privacy.e2e.js.
 *
 * Nothing here knows the app's schema. That is the point: a store or a place
 * added later is scanned without anyone remembering to add it here.
 */

/**
 * Where a secret marker can be read in stored data.
 *
 * Found as text, UTF-16 bytes or Base64 (a data URL or a Base64 field is still
 * readable). Encrypted data never contains it.
 * @param {import("@playwright/test").Page} page
 * @param {string} marker  ASCII only
 * @returns {Promise<string[]>} the places, e.g. "idb NoteBerg/files [file-1].data"
 */
export function findMarker(page, marker) {
  return page.evaluate(async (marker) => {
    const ascii = new TextEncoder().encode(marker);
    const utf16 = new Uint8Array(ascii.length * 2);
    ascii.forEach((b, i) => {
      utf16[i * 2] = b;
    });
    // The marker inside Base64 text, at each of the three byte alignments.
    // The first and last characters depend on the neighbouring bytes: dropped.
    const base64Forms = [0, 1, 2].map((offset) => {
      const padded = new Uint8Array(offset + ascii.length);
      padded.set(ascii, offset);
      const text = btoa(String.fromCharCode(...padded));
      const start = Math.ceil((offset * 4) / 3) + 1;
      const end = Math.floor(((offset + ascii.length) * 4) / 3) - 1;
      return text.slice(start, end);
    });

    const latin1 = (bytes) => {
      let s = "";
      for (let i = 0; i < bytes.length; i += 0x8000)
        s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return s;
    };
    const textHas = (s) => s.includes(marker) || base64Forms.some((form) => s.includes(form));
    const bytesHave = (bytes) => {
      const s = latin1(bytes);
      return textHas(s) || s.includes(latin1(utf16));
    };

    const found = [];
    const seen = new WeakSet();
    async function visit(value, where) {
      if (value === null || value === undefined) return;
      if (typeof value === "string") {
        if (textHas(value)) found.push(where);
        return;
      }
      if (typeof value !== "object") return;
      if (seen.has(value)) return;
      seen.add(value);
      if (value instanceof Blob) {
        if (bytesHave(new Uint8Array(await value.arrayBuffer()))) found.push(where);
        return;
      }
      if (value instanceof ArrayBuffer) {
        if (bytesHave(new Uint8Array(value))) found.push(where);
        return;
      }
      if (ArrayBuffer.isView(value)) {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        if (bytesHave(bytes)) found.push(where);
        return;
      }
      if (value instanceof Map) {
        for (const [k, v] of value) await visit(v, `${where}.${String(k)}`);
        return;
      }
      const entries = Array.isArray(value) ? value.entries() : Object.entries(value);
      for (const [k, v] of entries) {
        if (typeof k === "string" && textHas(k)) found.push(`${where} (key ${k})`);
        await visit(v, `${where}.${k}`);
      }
    }

    const request = (r) =>
      new Promise((resolve, reject) => {
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });

    for (const { name } of await indexedDB.databases()) {
      const db = await request(indexedDB.open(name));
      for (const storeName of db.objectStoreNames) {
        const store = db.transaction(storeName).objectStore(storeName);
        const [keys, values] = await Promise.all([
          request(store.getAllKeys()),
          request(store.getAll()),
        ]);
        for (let i = 0; i < keys.length; i++) {
          const where = `idb ${name}/${storeName} [${JSON.stringify(keys[i])}]`;
          if (textHas(JSON.stringify(keys[i]))) found.push(`${where} (key)`);
          await visit(values[i], where);
        }
      }
      db.close();
    }

    for (const [label, storage] of [
      ["localStorage", localStorage],
      ["sessionStorage", sessionStorage],
    ]) {
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (textHas(key) || textHas(storage.getItem(key) ?? "")) found.push(`${label} ${key}`);
      }
    }

    for (const cacheName of await caches.keys()) {
      const cache = await caches.open(cacheName);
      for (const req of await cache.keys()) {
        const response = await cache.match(req);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (textHas(req.url) || bytesHave(bytes)) found.push(`cache ${cacheName} ${req.url}`);
      }
    }

    async function walk(dir, path) {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === "directory") await walk(handle, `${path}${name}/`);
        else {
          const file = await handle.getFile();
          if (textHas(name) || bytesHave(new Uint8Array(await file.arrayBuffer())))
            found.push(`opfs ${path}${name}`);
        }
      }
    }
    try {
      await walk(await navigator.storage.getDirectory(), "/");
    } catch {
      // no origin-private file system in this browser
    }

    return found;
  }, marker);
}

/**
 * Every IndexedDB database and its stores, e.g. { NoteBerg: ["files", ...] }.
 * @returns {Promise<Record<string, string[]>>}
 */
export function storageInventory(page) {
  return page.evaluate(async () => {
    const inventory = {};
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      inventory[name] = [...db.objectStoreNames].sort();
      db.close();
    }
    return inventory;
  });
}

/**
 * The field names used across all records of a store.
 * @returns {Promise<string[]>}
 */
export function fieldNames(page, database, storeName) {
  return page.evaluate(
    async ({ database, storeName }) => {
      const db = await new Promise((resolve, reject) => {
        const r = indexedDB.open(database);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const rows = await new Promise((resolve, reject) => {
        const r = db.transaction(storeName).objectStore(storeName).getAll();
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      db.close();
      return [...new Set(rows.flatMap((row) => Object.keys(row)))].sort();
    },
    { database, storeName },
  );
}
