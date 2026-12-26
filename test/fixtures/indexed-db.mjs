// The parts of IndexedDB the trusted area uses. Requests settle in a later microtask, as real ones do.
export function fakeIndexedDB() {
  const records = new Map();
  const state = { stores: [], open: 0, openError: undefined, abortError: undefined };

  function transaction() {
    const writes = [];
    const current = {};
    current.objectStore = () => ({
      get: (key) => ({ result: structuredClone(records.get(key)) }),
      put: (value, key) => writes.push([key, structuredClone(value)]),
    });
    queueMicrotask(() => {
      if (state.abortError) {
        current.error = state.abortError;
        current.onabort();
        return;
      }
      for (const [key, value] of writes) records.set(key, value);
      current.oncomplete();
    });
    return current;
  }

  const database = {
    createObjectStore: (name) => void state.stores.push(name),
    transaction,
    close: () => void state.open--,
  };

  function open() {
    const request = {};
    queueMicrotask(() => {
      if (state.openError) {
        request.error = state.openError;
        request.onerror();
        return;
      }
      request.result = database;
      if (!state.stores.length) request.onupgradeneeded();
      state.open++;
      request.onsuccess();
    });
    return request;
  }

  return { open, records, state };
}
