import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

async function seed({ page }) {
  await page.evaluate(`new Promise((resolve, reject) => {
    document.cookie = 'theme=dark; Path=/';
    document.cookie = 'session=fixture-cookie-secret; Path=/';
    localStorage.setItem('password', 'fixture-local-secret');
    sessionStorage.setItem('page-mode', 'preview');
    const opening = indexedDB.open('fixture-db', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('records', { keyPath: 'id' });
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const txn = db.transaction('records', 'readwrite');
      txn.objectStore('records').put({ id: 1, token: 'fixture-idb-secret', note: 'seeded' });
      txn.oncomplete = () => { db.close(); resolve(true); };
      txn.onabort = () => reject(txn.error);
    };
  })`);
}

async function cookies(mcp, tabId) {
  const area = 'cookies';
  const { entries } = await assertOutcome(
    mcp,
    { name: 'browser_storage', args: { tabId, area, action: 'list' } },
    ({ entries }) => {
      assert.equal(entries.find(({ name }) => name === 'theme').value, 'dark');
      const login = entries.find(({ name }) => name === 'session');
      assert.equal(login.value, '[redacted]');
      assert.equal(login.hidden, true);
    },
  );
  const cookieId = entries.find(({ name }) => name === 'theme').cookieId;
  const call = (action, fields) => mcp.call('browser_storage', { tabId, area, action, ...fields });
  assert.equal((await call('delete', { cookieId })).removed, true);
  assert.equal((await call('get', { key: 'theme' })).found, false);
  assert.equal((await call('set', { cookie: { name: 'theme', value: 'light', path: '/' } })).written, true);
  assert.equal((await call('get', { key: 'theme' })).value, 'light');
}

async function indexedDb(mcp, tabId) {
  const call = (action, fields) => mcp.call('browser_storage', { tabId, action, area: 'indexedDB', ...fields });
  const target = { database: 'fixture-db', store: 'records' };
  const first = await call('get', { ...target, idbKey: '1' });
  assert.deepEqual(first.value, { id: 1, token: '[redacted]', note: 'seeded' });
  const written = await call('set', { ...target, json: '{"id":2,"name":"new"}' });
  assert.equal(written.committed, true);
  assert.equal(written.key, 2);
  const firstPage = await call('list', { ...target, limit: 1 });
  assert.equal(firstPage.entries.length, 1);
  assert.equal((await call('list', { ...target, cursor: firstPage.cursor })).entries[0].key, 2);
  assert.equal((await call('delete', { ...target, idbKey: '1' })).committed, true);
  assert.equal((await call('clear', target)).committed, true);
  assert.deepEqual((await call('list', target)).entries, []);
}

async function run({ mcp, openFixture, waitFor }) {
  const tab = await openFixture();
  const { tabId, page } = tab;
  await seed(tab);
  await cookies(mcp, tabId);
  await indexedDb(mcp, tabId);
  const local = (action, fields) => mcp.call('browser_storage', { tabId, action, area: 'local', ...fields });
  assert.equal((await local('get', { key: 'password' })).hidden, true);
  await local('set', { key: '', value: 'false' });
  await page.evaluate('document.body.dataset.beforeStorageReload = "true"');
  await mcp.call('browser_history', { tabId, direction: 'reload' });
  const persisted = await waitFor(async () => {
    const reloaded = await page.evaluate(
      'document.readyState === "complete" && !document.body.dataset.beforeStorageReload',
    );
    return reloaded && local('get', { key: '' });
  }, 'the new document to expose its persisted storage');
  assert.equal(persisted.value, 'false');
  const second = await openFixture();
  const session = (id) => mcp.call('browser_storage', { tabId: id, area: 'session', action: 'get', key: 'page-mode' });
  assert.equal((await session(tabId)).value, 'preview');
  assert.equal((await session(second.tabId)).found, false);
  await local('clear');
  assert.deepEqual((await local('list')).entries, []);
}

export const siteStorage = {
  id: 'site-storage',
  title: 'Manage site storage and hide fixture credentials',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
