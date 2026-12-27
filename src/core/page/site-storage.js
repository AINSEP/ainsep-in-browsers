// These functions are serialized independently and run in the selected document's main world.
export function webStorageOperation({ origin, area, action, key, value, offset, limit }) {
  // Chrome reports "file://" inside a file page while its address has the origin "null", so that origin is not compared.
  if (origin !== 'null' && location.origin !== origin) return { error: 'The storage document changed.' };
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
  if (origin !== 'null' && location.origin !== origin) return { error: 'The storage document changed.' };
  if (!database) {
    if (!indexedDB.databases) return { databases: [], unavailable: 'This browser does not enumerate databases.' };
    const all = (await indexedDB.databases()).sort((left, right) => left.name.localeCompare(right.name));
    const end = offset + limit;
    return { databases: all.slice(offset, end), ...(end < all.length && { cursor: String(end) }) };
  }
  if (indexedDB.databases && !(await indexedDB.databases()).some(({ name }) => name === database)) {
    return { error: 'The requested database does not exist.' };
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

export async function indexedDbRead({ origin, database, store, index, idbKey, offset, limit }) {
  if (origin !== 'null' && location.origin !== origin) return { error: 'The storage document changed.' };
  function describe(value, seen = new WeakSet()) {
    // The standard object brand is the word inside `[object Type]`, including primitives.
    const type = Object.prototype.toString.call(value).slice(8, -1);
    if (['BigInt', 'Undefined', 'Date', 'RegExp'].includes(type)) return { type, value: String(value) };
    if (type === 'Null' || typeof value !== 'object') return value;
    if (seen.has(value)) return { type: 'CircularReference' };
    seen.add(value);
    const nested = (item) => describe(item, seen);
    if (type === 'Array') return value.map(nested);
    if (type === 'Object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, nested(item)]));
    if (['Map', 'Set'].includes(type)) return { type, entries: [...value].map(nested) };
    return { type, bytes: value.byteLength ?? value.size };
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
  return new Promise((resolve, reject) => {
    const source = db.transaction(store).objectStore(store);
    const lookup = index ? source.index(index) : source;
    const cursor = lookup.openCursor(idbKey ? JSON.parse(idbKey) : null);
    const paths = { keyPath: source.keyPath, ...(index && { indexKeyPath: lookup.keyPath }) };
    const entries = [];
    let skip = offset;
    cursor.onerror = () => reject(cursor.error);
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item || entries.length >= limit)
        return resolve({ entries, ...paths, ...(item && { cursor: String(offset + entries.length) }) });
      if (skip) {
        // IndexedDB's native advance count is an unsigned 32-bit integer.
        const advance = Math.min(skip, 0xffffffff);
        skip -= advance;
        return item.advance(advance);
      }
      const { primaryKey, key, value } = item;
      entries.push({ key: describe(primaryKey), value: describe(value), ...(index && { indexKey: describe(key) }) });
      item.continue();
    };
  }).finally(() => db.close());
}

export async function indexedDbWrite({ origin, database, store, action, idbKey, json }) {
  if (origin !== 'null' && location.origin !== origin) return { error: 'The storage document changed.' };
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
    if (action === 'set') return { committed: true, written: true, key: change.result, keyPath: target.keyPath };
    return { committed: true, removed: true };
  } finally {
    db.close();
  }
}
