const databaseName = 'ainsep-trusted';
const storeName = 'records';

function openDatabase(indexedDB) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// The connection is closed after each use, so none is left open for a suspended background to lose.
async function transact(indexedDB, mode, act) {
  const database = await openDatabase(indexedDB);
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(storeName, mode);
      const result = act(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

/**
 * Durable records that only extension pages can reach. Content scripts can read and write storage.local,
 * but the IndexedDB they see belongs to the web page, in Chrome and in Firefox.
 */
export function createTrustedArea(indexedDB) {
  return {
    async get(key) {
      const request = await transact(indexedDB, 'readonly', (store) => store.get(key));
      return request.result === undefined ? {} : { [key]: request.result };
    },
    async set(items) {
      await transact(indexedDB, 'readwrite', (store) => {
        for (const [key, value] of Object.entries(items)) store.put(value, key);
      });
    },
  };
}
