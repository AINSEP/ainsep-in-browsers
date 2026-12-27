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
  assert.equal((await call('clear')).removed, 2);
  assert.deepEqual((await call('list')).entries, []);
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
  const inventory = await call('list');
  await assert.rejects(call('list', { database: 'missing-db' }), /does not exist/i);
  assert.deepEqual((await call('list')).databases, inventory.databases);
}

async function isolateIframe({ mcp, fixture, waitFor }, { tabId, page }) {
  const url = JSON.stringify(fixture.otherUrl('/outside-frame'));
  await page.evaluate(`(() => {
    const frame = document.createElement('iframe');
    frame.src = ${url};
    document.body.append(frame);
  })()`);
  const frameId = await waitFor(async () => {
    const { best } = await mcp.call('browser_find', { tabId, query: 'Outside frame action' });
    return best?.frameId;
  }, 'the cross-origin storage frame');
  const local = (action, fields) => mcp.call('browser_storage', { tabId, area: 'local', action, ...fields });
  const key = 'frame-only';
  assert.equal((await local('set', { frameId, key, value: 'embedded' })).written, true);
  assert.equal((await local('get', { frameId, key })).value, 'embedded');
  assert.equal((await local('get', { key })).found, false);
  assert.equal((await local('delete', { frameId, key })).removed, true);
}

async function pagePastOversizedValue(mcp, { page, tabId }) {
  await page.evaluate(`(() => {
    // A page-created value can exceed the native message budget even though it fits in Web Storage.
    localStorage.setItem('a-oversized', 'x'.repeat(1_200_000));
    localStorage.setItem('b-visible', 'retained');
  })()`);
  const args = { tabId, area: 'local', action: 'list' };
  const first = await mcp.call('browser_storage', args);
  assert.equal(first.omittedEntries, 1);
  assert.equal(first.cursor, '1');
  const next = await mcp.call('browser_storage', { ...args, cursor: first.cursor });
  assert.deepEqual(next.entries, [{ key: 'b-visible', value: 'retained' }]);
}

async function run(context) {
  const { mcp, openFixture, waitFor } = context;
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
  await pagePastOversizedValue(mcp, tab);
  await isolateIframe(context, tab);
}

export const siteStorage = {
  id: 'site-storage',
  title: 'Manage site storage and hide fixture credentials',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
