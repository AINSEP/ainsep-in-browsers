import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrustedArea } from '../../../src/webext/trusted-area.js';
import { fakeIndexedDB } from '../../fixtures/indexed-db.mjs';

test('records persist in one store and come back as copies', async () => {
  const indexedDB = fakeIndexedDB();
  const area = createTrustedArea(indexedDB);
  assert.deepEqual(await area.get('entries'), {});
  const entries = [{ name: 'Work' }];
  await area.set({ entries, other: 1 });
  entries[0].name = 'Changed';
  const restarted = createTrustedArea(indexedDB);
  assert.deepEqual(await restarted.get('entries'), { entries: [{ name: 'Work' }] });
  assert.deepEqual(await restarted.get('other'), { other: 1 });
  assert.deepEqual(indexedDB.state.stores, ['records']);
  assert.equal(indexedDB.state.open, 0);
});

test('a database that cannot open or write reports the failure and keeps the last record', async () => {
  const indexedDB = fakeIndexedDB();
  const area = createTrustedArea(indexedDB);
  await area.set({ entries: 'first' });
  indexedDB.state.abortError = new Error('Quota exceeded.');
  await assert.rejects(area.set({ entries: 'second' }), /Quota exceeded/);
  indexedDB.state.abortError = undefined;
  assert.deepEqual(await area.get('entries'), { entries: 'first' });
  assert.equal(indexedDB.state.open, 0);
  indexedDB.state.openError = new Error('The database is unavailable.');
  await assert.rejects(area.get('entries'), /unavailable/);
});
