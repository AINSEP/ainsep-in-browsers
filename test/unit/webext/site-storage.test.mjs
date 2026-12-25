import assert from 'node:assert/strict';
import test from 'node:test';
import { createSiteStorage } from '../../../src/webext/site-storage.js';

const scope = {
  tabId: 7,
  frameId: 0,
  documentId: 'doc',
  origin: 'https://fixture.test',
  url: 'https://fixture.test/path',
  topUrl: 'https://fixture.test/',
  check: async () => {},
};

test('cookie identity distinguishes paths and partitions and only exposes safe values', async () => {
  const all = [
    {
      name: 'theme',
      value: 'light',
      domain: 'fixture.test',
      path: '/',
      hostOnly: true,
      secure: true,
      storeId: 'default',
    },
    {
      name: 'theme',
      value: 'dark',
      domain: 'fixture.test',
      path: '/path',
      hostOnly: true,
      secure: true,
      storeId: 'default',
    },
    {
      name: 'session',
      value: 'dummy-secret',
      domain: 'fixture.test',
      path: '/',
      httpOnly: true,
      secure: true,
      storeId: 'default',
    },
  ];
  const writes = [];
  const api = {
    tabs: { get: async () => ({}) },
    cookies: {
      getAllCookieStores: async () => [{ tabIds: [7], id: 'default' }],
      getAll: async ({ partitionKey }) => (partitionKey ? [{ ...all[0], partitionKey }] : all),
      getPartitionKey: async () => ({ partitionKey: { topLevelSite: 'https://fixture.test' } }),
      set: async (cookie) => {
        writes.push(cookie);
        return cookie;
      },
    },
  };
  const call = createSiteStorage(api);
  const ids = new Map();
  const allocateCookieId = (key) => {
    if (!ids.has(key)) ids.set(key, String(ids.size + 1));
    return ids.get(key);
  };
  const operation = { area: 'cookies', offset: 0, limit: 10, allocateCookieId };
  const { entries } = await call(scope, { ...operation, action: 'list' });
  assert.equal(new Set(entries.map(({ cookieId }) => cookieId)).size, 4);
  assert.equal(entries.find(({ name }) => name === 'session').hidden, true);
  await assert.rejects(call(scope, { ...operation, action: 'get', key: 'theme' }), /More than one/);
  const item = entries.find(({ path }) => path === '/path');
  assert.equal((await call(scope, { ...operation, action: 'get', cookieId: item.cookieId })).value, 'dark');
  assert.equal((await call(scope, { ...operation, action: 'delete', cookieId: item.cookieId })).removed, true);
  assert.equal(writes[0].path, '/path');
  assert.equal(writes[0].storeId, 'default');
  assert.equal((await call(scope, { ...operation, action: 'set', cookie: { name: 'test', value: '' } })).written, true);
  assert.equal(writes[1].value, '');
});

test('web storage and database operations run in the exact document main world', async () => {
  const calls = [];
  const api = {
    scripting: {
      executeScript: async (input) => {
        calls.push(input);
        return [{ documentId: 'doc', result: { value: '' } }];
      },
    },
  };
  const call = createSiteStorage(api);
  assert.deepEqual(await call(scope, { area: 'local', action: 'get', key: '' }), { value: '' });
  await call(scope, { area: 'indexedDB', database: 'app', store: 'settings', action: 'set', json: 'false' });
  assert.deepEqual(calls[0].target, { tabId: 7, documentIds: ['doc'] });
  assert.equal(calls[0].world, 'MAIN');
  assert.equal(calls[0].func.name, 'webStorageOperation');
  assert.equal(calls[1].func.name, 'indexedDbWrite');
});
