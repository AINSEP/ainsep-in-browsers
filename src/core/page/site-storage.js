// These functions are serialized independently and run in the selected document's main world.
export function webStorageOperation({ origin, area, action, key, value, offset, limit }) {
  if (location.origin !== origin) return { error: 'The storage document changed.' };
  const storage = area === 'local' ? localStorage : sessionStorage;
  if (action === 'list') {
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).sort();
    const end = offset + limit;
    return {
      entries: keys.slice(offset, end).map((key) => ({ key, value: storage.getItem(key) })),
      ...(end < keys.length && { cursor: String(end) }),
    };
  }
  if (action === 'get') {
    const value = storage.getItem(key);
    return value === null ? { found: false, key } : { found: true, key, value };
  }
  if (action === 'set') {
    storage.setItem(key, value);
    return { key, written: true };
  }
  if (action === 'delete') {
    const removed = storage.getItem(key) !== null;
    storage.removeItem(key);
    return { key, removed };
  }
  const removed = storage.length;
  storage.clear();
  return { removed };
}

export async function indexedDbInventory({ origin, database, offset, limit }) {
  if (location.origin !== origin) return { error: 'The storage document changed.' };
  if (!database) {
    if (!indexedDB.databases) return { databases: [], unavailable: 'This browser does not enumerate databases.' };
    const all = (await indexedDB.databases()).sort((left, right) => left.name.localeCompare(right.name));
    const end = offset + limit;
    return { databases: all.slice(offset, end), ...(end < all.length && { cursor: String(end) }) };
  }
  const db = await new Promise((resolve, reject) => {
    const opening = indexedDB.open(database);
    let blocked = false;
    opening.onblocked = () => {
      blocked = true;
      reject(new Error('The database is blocked by an open version change.'));
    };
    opening.onupgradeneeded = () => opening.transaction.abort();
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => (blocked ? opening.result.close() : resolve(opening.result));
  });
  db.onversionchange = () => db.close();
  try {
    const stores = [...db.objectStoreNames];
    const entries = stores.slice(offset, offset + limit).map((name) => {
      const store = db.transaction(name).objectStore(name);
      const indexes = [...store.indexNames].map((indexName) => {
        const { name, keyPath, unique, multiEntry } = store.index(indexName);
        return { name, keyPath, unique, multiEntry };
      });
      return { name, keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes };
    });
    return {
      database,
      version: db.version,
      stores: entries,
      ...(offset + limit < stores.length && { cursor: String(offset + limit) }),
    };
  } finally {
    db.close();
  }
}

export async function indexedDbRead({ origin, database, store, action, index, idbKey, offset, limit }) {
  if (location.origin !== origin) return { error: 'The storage document changed.' };
  function describe(value, seen = new WeakSet()) {
    if (value === undefined) return { type: 'Undefined' };
    if (typeof value === 'bigint') return { type: 'BigInt', value: String(value) };
    if (!value || typeof value !== 'object') return value;
    if (seen.has(value)) return { type: 'CircularReference' };
    seen.add(value);
    const type = value.constructor.name;
    if (value instanceof Date || value instanceof RegExp) return { type, value: String(value) };
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return { type, bytes: value.byteLength };
    if (value instanceof Blob) return { type, bytes: value.size, mimeType: value.type };
    if (value instanceof Map || value instanceof Set)
      return { type, entries: [...value].map((item) => describe(item, seen)) };
    if (Array.isArray(value)) return value.map((item) => describe(item, seen));
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, describe(item, seen)]));
  }
  const db = await new Promise((resolve, reject) => {
    const opening = indexedDB.open(database);
    opening.onupgradeneeded = () => opening.transaction.abort();
    opening.onblocked = () => {
      opening.onsuccess = () => opening.result.close();
      reject(new Error('Database blocked.'));
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => resolve(opening.result);
  });
  db.onversionchange = () => db.close();
  try {
    const source = db.transaction(store).objectStore(store);
    const cursor = (index ? source.index(index) : source).openCursor(
      action === 'get' ? IDBKeyRange.only(JSON.parse(idbKey)) : null,
    );
    return await new Promise((resolve, reject) => {
      const entries = [];
      let skip = offset;
      cursor.onerror = () => reject(cursor.error);
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item || entries.length >= limit)
          return resolve({ entries, ...(item && { cursor: String(offset + entries.length) }) });
        if (skip) {
          // IndexedDB's native advance count is an unsigned 32-bit integer.
          item.advance(Math.min(skip, 0xffffffff));
          skip -= Math.min(skip, 0xffffffff);
          return;
        }
        entries.push({ key: describe(item.primaryKey), value: describe(item.value) });
        item.continue();
      };
    });
  } finally {
    db.close();
  }
}

export async function indexedDbWrite({ origin, database, store, action, idbKey, json }) {
  if (location.origin !== origin) return { error: 'The storage document changed.' };
  const db = await new Promise((resolve, reject) => {
    const opening = indexedDB.open(database);
    opening.onupgradeneeded = () => opening.transaction.abort();
    opening.onblocked = () => {
      opening.onsuccess = () => opening.result.close();
      reject(new Error('Database blocked.'));
    };
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => resolve(opening.result);
  });
  db.onversionchange = () => db.close();
  try {
    const transaction = db.transaction(store, 'readwrite');
    const target = transaction.objectStore(store);
    const key = idbKey === undefined ? undefined : JSON.parse(idbKey);
    const change =
      action === 'set' ? target.put(JSON.parse(json), key) : action === 'delete' ? target.delete(key) : target.clear();
    await new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted.'));
    });
    if (action === 'set') return { committed: true, written: true, key: change.result };
    return { committed: true, removed: true };
  } finally {
    db.close();
  }
}
