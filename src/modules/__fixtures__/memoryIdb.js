/**
 * A small in-memory stand-in for `idb`, for tests that use several databases or
 * transactions. Records are copied shallowly on the way in and out, so a test
 * sees what was written and not what is changed afterwards. Blobs are kept by
 * reference (jsdom's structuredClone cannot copy them).
 *
 *   const idb = createMemoryIdb();
 *   vi.mock("idb", () => ({ openDB: (...args) => idb.openDB(...args) }));
 */
export function createMemoryIdb() {
  const databases = new Map(); // name -> Map(store -> { keyPath, rows: Map(json key -> record) })
  const idb = {
    /** Called before each write; throw to make the write fail. */
    onWrite: null,
    opened: [],
    databases,
    /** The records of a store, in key order. */
    rows(database, store) {
      return [...(databases.get(database)?.get(store)?.rows.values() ?? [])];
    },
    row(database, store, key) {
      return databases.get(database)?.get(store)?.rows.get(JSON.stringify(key));
    },
    reset() {
      databases.clear();
      idb.onWrite = null;
      idb.opened = [];
    },

    async openDB(name, _version, { upgrade } = {}) {
      idb.opened.push(name);
      if (!databases.has(name)) {
        const stores = new Map();
        databases.set(name, stores);
        upgrade?.(
          {
            objectStoreNames: { contains: (store) => stores.has(store) },
            createObjectStore(store, { keyPath, autoIncrement = false }) {
              stores.set(store, { keyPath, autoIncrement, next: 1, rows: new Map() });
              return { createIndex: () => {} };
            },
            deleteObjectStore: (store) => stores.delete(store),
          },
          0,
        );
      }
      const stores = databases.get(name);

      const keyOf = ({ keyPath }, record) =>
        Array.isArray(keyPath) ? keyPath.map((k) => record[k]) : record[keyPath];
      const api = (storeName) => {
        const store = stores.get(storeName);
        if (!store) throw new Error(`No object store ${storeName}`);
        return {
          get: async (key) => {
            const row = store.rows.get(JSON.stringify(key));
            return row && { ...row };
          },
          put: async (record) => {
            idb.onWrite?.(storeName, record);
            store.rows.set(JSON.stringify(keyOf(store, record)), { ...record });
          },
          add: async (record) => {
            idb.onWrite?.(storeName, record);
            const stored = { ...record };
            if (store.autoIncrement && stored[store.keyPath] === undefined)
              stored[store.keyPath] = store.next++;
            store.rows.set(JSON.stringify(keyOf(store, stored)), stored);
            return keyOf(store, stored);
          },
          delete: async (key) => void store.rows.delete(JSON.stringify(key)),
          clear: async () => store.rows.clear(),
          count: async (key) =>
            key === undefined ? store.rows.size : store.rows.has(JSON.stringify(key)) ? 1 : 0,
          getAll: async () => [...store.rows.values()].map((row) => ({ ...row })),
          getAllKeys: async () => [...store.rows.keys()].map((key) => JSON.parse(key)),
          // Index names equal the field they index, as everywhere in this app.
          // Without a value: every record, in the order of the index.
          getAllFromIndex: async (index, value) =>
            [...store.rows.values()]
              .filter((row) => value === undefined || row[index] === value)
              .sort((a, b) => (a[index] < b[index] ? -1 : a[index] > b[index] ? 1 : 0))
              .map((r) => ({ ...r })),
          openCursor: async () => {
            const rows = [...store.rows.values()];
            const at = (i) =>
              i < rows.length ? { value: { ...rows[i] }, continue: async () => at(i + 1) } : null;
            return at(0);
          },
        };
      };
      const shortcut =
        (method) =>
        async (storeName, ...args) =>
          api(storeName)[method](...args);
      return {
        ...Object.fromEntries(
          [
            "get",
            "put",
            "add",
            "delete",
            "clear",
            "count",
            "getAll",
            "getAllKeys",
            "getAllFromIndex",
          ].map((method) => [method, shortcut(method)]),
        ),
        transaction: (names) => ({
          objectStore: (storeName) => api(storeName),
          store: api(Array.isArray(names) ? names[0] : names),
          done: Promise.resolve(),
        }),
      };
    },
  };
  return idb;
}
