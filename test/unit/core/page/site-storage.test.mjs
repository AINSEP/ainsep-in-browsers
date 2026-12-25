import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  indexedDbInventory,
  indexedDbRead,
  indexedDbWrite,
  webStorageOperation,
} from '../../../../src/core/page/site-storage.js';

const origin = 'https://fixture.test';

function globals(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
}

test('Web Storage preserves empty strings and keys, pages safely and separates areas', (t) => {
  const { window } = new JSDOM('', { url: origin });
  globals(t, { location: window.location, localStorage: window.localStorage, sessionStorage: window.sessionStorage });
  const call = (action, details) => webStorageOperation({ origin, area: 'local', action, ...details });
  assert.equal(call('set', { key: '', value: '' }).written, true);
  call('set', { key: 'getItem', value: 'false' });
  assert.deepEqual(call('get', { key: '' }), { found: true, key: '', value: '' });
  assert.equal(call('get', { key: 'missing' }).found, false);
  assert.deepEqual(call('list', { offset: 0, limit: 1 }), { entries: [{ key: '', value: '' }], cursor: '1' });
  assert.deepEqual(call('list', { offset: 1, limit: 1 }).entries, [{ key: 'getItem', value: 'false' }]);
  assert.equal(webStorageOperation({ origin, area: 'session', action: 'get', key: '' }).found, false);
  assert.equal(call('delete', { key: 'missing' }).removed, false);
  assert.equal(call('delete', { key: 'getItem' }).removed, true);
  assert.equal(call('clear').removed, 1);
  assert.ok(webStorageOperation({ origin: 'https://other.test', area: 'local', action: 'clear' }).error);
});

function databaseFixture(t) {
  const records = new Map([
    [1, { value: 'F' }],
    [2, { value: new Date('2026-12-25T00:00:00Z') }],
  ]);
  let closed = 0;
  let blocked = false;
  let abortWrite = false;
  let created = false;
  let cursorFailure;
  const database = {
    objectStoreNames: ['records'],
    version: 3,
    close: () => {
      closed++;
    },
    transaction() {
      const transaction = { objectStore: () => index };
      const commit = (apply) => {
        queueMicrotask(() => {
          if (abortWrite) transaction.onabort();
          else {
            apply();
            transaction.oncomplete();
          }
        });
      };
      const index = {
        keyPath: 'id',
        autoIncrement: false,
        indexNames: ['by-name'],
        index: () => index,
        put(value, key) {
          const id = key ?? value.id;
          commit(() => records.set(id, value));
          return { result: id };
        },
        delete: (key) => commit(() => records.delete(key)),
        clear: () => commit(() => records.clear()),
        openCursor(key) {
          const request = {};
          const queue = [...records].filter(([id]) => key === null || id === key);
          const next = () => {
            const entry = queue.shift();
            request.result = entry
              ? {
                  primaryKey: entry[0],
                  value: entry[1],
                  continue: () => queueMicrotask(next),
                  advance: (count) => {
                    queue.splice(0, count - 1);
                    queueMicrotask(next);
                  },
                }
              : null;
            request.onsuccess();
          };
          queueMicrotask(() => {
            if (cursorFailure) {
              request.error = cursorFailure;
              request.onerror();
            } else next();
          });
          return request;
        },
      };
      return transaction;
    },
  };
  const indexedDB = {
    databases: async () => [
      { name: 'fixture', version: 3 },
      { name: 'another', version: 1 },
    ],
    open(name) {
      const request = {
        result: database,
        error: undefined,
        transaction: {
          abort: () => {
            created = false;
          },
        },
      };
      queueMicrotask(() => {
        if (blocked) {
          request.onblocked();
          request.onsuccess();
        } else if (name === 'missing') {
          created = true;
          request.onupgradeneeded();
          request.error = new Error('Missing database');
          request.onerror();
        } else request.onsuccess();
      });
      return request;
    },
  };
  globals(t, { location: { origin }, indexedDB, IDBKeyRange: { only: (key) => key } });
  return {
    records,
    database,
    indexedDB,
    blocked: () => {
      blocked = true;
    },
    abortWrite: () => {
      abortWrite = true;
    },
    failCursor(error) {
      cursorFailure = error;
    },
    isCreated: () => created,
    closed: () => closed,
  };
}

test('IndexedDB reports inventory, page cursors and typed values without opening a missing database', async (t) => {
  const fixture = databaseFixture(t);
  const operation = { origin, database: 'fixture', store: 'records', offset: 0, limit: 1 };
  const all = await indexedDbInventory({ origin, offset: 0, limit: 1 });
  assert.equal(all.databases[0].name, 'another');
  assert.equal(all.cursor, '1');
  fixture.database.objectStoreNames.push('extra');
  const catalog = await indexedDbInventory(operation);
  assert.equal(catalog.version, 3);
  assert.equal(catalog.cursor, '1');
  assert.equal(catalog.stores[0].keyPath, 'id');
  fixture.database.onversionchange();
  const first = await indexedDbRead({ ...operation, action: 'list' });
  assert.deepEqual(first.entries, [{ key: 1, value: { value: 'F' } }]);
  assert.equal(first.keyPath, 'id');
  assert.equal(first.cursor, '1');
  const next = await indexedDbRead({ ...operation, offset: 1, action: 'list', index: 'by-name' });
  assert.equal(next.indexKeyPath, 'id');
  assert.equal(next.entries[0].value.value.type, 'Date');
  assert.equal(next.cursor, undefined);
  assert.equal((await indexedDbRead({ ...operation, action: 'get', idbKey: '3' })).entries.length, 0);
  assert.match((await indexedDbInventory({ ...operation, database: 'absent' })).error, /does not exist/);
  fixture.indexedDB.databases = undefined;
  await assert.rejects(indexedDbInventory({ ...operation, database: 'missing' }), /Missing database/);
  assert.equal(fixture.isCreated(), false);
  fixture.blocked();
  await assert.rejects(indexedDbRead(operation), /Database blocked/);
  assert.ok(fixture.closed() >= 5);
});

test('IndexedDB writes only report success after commit and handle aborted transactions', async (t) => {
  const { records, abortWrite, database, closed } = databaseFixture(t);
  const operation = { origin, database: 'fixture', store: 'records' };
  assert.deepEqual(await indexedDbWrite({ ...operation, action: 'set', json: '{"id":3,"value":false}' }), {
    committed: true,
    written: true,
    key: 3,
    keyPath: 'id',
  });
  assert.equal(records.get(3).value, false);
  const beforeClose = closed();
  database.onversionchange();
  assert.equal(closed(), beforeClose + 1);
  await indexedDbWrite({ ...operation, action: 'delete', idbKey: '1' });
  assert.equal(records.has(1), false);
  await indexedDbWrite({ ...operation, action: 'clear' });
  assert.equal(records.size, 0);
  abortWrite();
  await assert.rejects(
    indexedDbWrite({ ...operation, action: 'set', idbKey: '9', json: 'false' }),
    /transaction aborted/,
  );
  assert.equal(records.has(9), false);
});

test('IndexedDB describes structured clone values and closes cursors after failures', async (t) => {
  const fixture = databaseFixture(t);
  const sample = { date: new Date(0), regex: /fixture/u, nested: [2n, undefined], typed: new Uint8Array([1, 2]) };
  sample.blob = new Blob(['abc']);
  sample.circle = sample;
  sample.map = new Map([['id', new Set([4])]]);
  fixture.records.set(3, sample);
  const target = { origin, database: 'fixture', store: 'records', offset: 0, limit: 4, idbKey: '3' };
  const { entries } = await indexedDbRead(target);
  assert.deepEqual(entries[0].value.nested, [
    { type: 'BigInt', value: '2' },
    { type: 'Undefined', value: 'undefined' },
  ]);
  assert.equal(entries[0].value.circle.type, 'CircularReference');
  assert.equal(entries[0].value.typed.bytes, 2);
  assert.deepEqual(entries[0].value.blob, { type: 'Blob', bytes: 3 });
  assert.equal(entries[0].value.regex.type, 'RegExp');
  assert.equal(entries[0].value.map.entries[0][1].type, 'Set');
  fixture.database.onversionchange();
  const closed = fixture.closed();
  fixture.failCursor(new Error('Cursor interrupted'));
  await assert.rejects(indexedDbRead(target), /Cursor interrupted/);
  assert.equal(fixture.closed(), closed + 1);
});

test('IndexedDB errors preserve an absent database and refuse operations after the document changes', async (t) => {
  const fixture = databaseFixture(t);
  for (const operation of [indexedDbInventory, indexedDbRead, indexedDbWrite]) {
    assert.match((await operation({ origin: 'https://other.test' })).error, /document changed/);
  }
  const target = { origin, database: 'missing', store: 'records' };
  await assert.rejects(indexedDbRead(target), /Missing database/);
  await assert.rejects(indexedDbWrite(target), /Missing database/);
  assert.equal(fixture.isCreated(), false);
  fixture.indexedDB.databases = undefined;
  assert.match((await indexedDbInventory({ origin })).unavailable, /does not enumerate/);
  fixture.blocked();
  await assert.rejects(indexedDbInventory(target), /blocked/);
  await assert.rejects(indexedDbWrite(target), /blocked/);
});
