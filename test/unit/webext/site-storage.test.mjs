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
        const index = all.findIndex(({ name, path }) => cookie.name === name && cookie.path === path);
        if (index !== -1) all.splice(index, 1);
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

test('Firefox keeps a container’s selected partition and expires exact cookies', async () => {
  const settings = [
    {
      name: 'ordinary',
      value: 'a',
      domain: '.fixture.test',
      path: '/',
      hostOnly: false,
      secure: false,
      firstPartyDomain: 'fixture.test',
      storeId: 'firefox-container-1',
    },
    {
      name: 'excluded',
      value: 'x',
      domain: 'fixture.test',
      path: '/',
      hostOnly: true,
      firstPartyDomain: 'other.test',
      storeId: 'firefox-container-1',
    },
  ];
  const requests = [];
  let partitionDeleted = false;
  const api = {
    tabs: { get: async () => ({ cookieStoreId: 'firefox-container-1' }) },
    cookies: {
      getAll: async ({ partitionKey, storeId }) => {
        assert.equal(storeId, 'firefox-container-1');
        return partitionKey
          ? [
              ...(!partitionDeleted
                ? [
                    {
                      ...settings[0],
                      firstPartyDomain: '',
                      value: 'b',
                      partitionKey: { topLevelSite: 'https://fixture.test' },
                    },
                  ]
                : []),
              {
                ...settings[0],
                firstPartyDomain: '',
                value: 'c',
                partitionKey: { topLevelSite: 'https://unrelated.test' },
              },
              {
                ...settings[0],
                firstPartyDomain: '',
                value: 'invalid',
                partitionKey: { topLevelSite: 'invalid site' },
              },
            ]
          : settings;
      },
      set: async (params) => {
        requests.push(params);
        if (params.partitionKey) partitionDeleted = true;
        // The browser retained the unpartitioned cookie even though it accepted the write request.
        return null;
      },
    },
  };
  const storage = createSiteStorage(api, { firefoxContainers: true });
  const base = { area: 'cookies', offset: 0, limit: 1, allocateCookieId: (identity) => identity };
  const { entries, cursor } = await storage(scope, { ...base, action: 'list' });
  assert.equal(entries.length, 1);
  assert.equal(cursor, '1');
  const next = await storage(scope, { ...base, action: 'list', offset: 1 });
  assert.equal(next.entries.length, 1);
  assert.equal((await storage(scope, { ...base, action: 'get', key: 'excluded' })).found, false);
  assert.equal((await storage(scope, { ...base, action: 'clear' })).removed, 1);
  assert.equal((await storage(scope, { ...base, action: 'delete', key: 'ordinary' })).removed, false);
  assert.ok(requests.every(({ storeId, domain }) => storeId === 'firefox-container-1' && domain === '.fixture.test'));
});

test('cookies tolerate missing store and partition APIs, and cancelled writes leave storage intact', async () => {
  let writes = 0;
  const standard = { name: 'login', value: 'secret-cookie', path: '/', domain: 'fixture.test' };
  const api = {
    tabs: { get: async () => ({}) },
    cookies: {
      getAllCookieStores: async () => [{ tabIds: [8], id: 'other' }],
      getAll: async () => [standard],
      set: async () => {
        writes++;
        return null;
      },
    },
  };
  const call = createSiteStorage(api);
  const base = { area: 'cookies', offset: 0, limit: 1, allocateCookieId: (name) => name };
  const receipt = await call(scope, { ...base, action: 'get', key: 'login' });
  assert.equal(receipt.value, '[redacted]');
  api.cookies.getPartitionKey = async () => ({});
  assert.equal((await call(scope, { ...base, action: 'list' })).entries.length, 1);
  assert.equal((await call(scope, { ...base, action: 'delete', key: 'absent' })).removed, false);
  assert.equal((await call(scope, { ...base, action: 'delete', key: 'login' })).removed, false);
  const cookie = { name: 'theme', value: 'light' };
  const signal = AbortSignal.abort(new Error('Storage call cancelled'));
  await assert.rejects(call(scope, { ...base, action: 'set', cookie, signal }), /cancelled/);
  assert.equal(writes, 1);
  assert.equal((await call(scope, { ...base, action: 'set', cookie })).written, false);
});

test('IndexedDB selection passes database key metadata from the exact document for a single record', async () => {
  let entries = [{ key: 'value', value: { visible: true } }];
  const calls = [];
  const api = {
    scripting: {
      async executeScript({ target, func, args }) {
        calls.push({ target, operation: args[0], handler: func.name });
        return [{ documentId: 'doc', result: { entries, keyPath: 'privateKey' } }];
      },
    },
  };
  const storage = createSiteStorage(api);
  const target = { area: 'indexedDB', database: 'fixture', store: 'rows' };
  assert.equal((await storage(scope, { ...target, action: 'get', idbKey: '1' })).keyPath, 'privateKey');
  assert.equal(calls[0].operation.limit, 1);
  entries = [];
  assert.deepEqual(await storage(scope, { ...target, action: 'get', idbKey: '2' }), { found: false });
  await storage(scope, { ...target, action: 'list' });
  await storage(scope, { ...target, action: 'list', store: undefined });
  assert.deepEqual(
    calls.map(({ handler }) => handler),
    ['indexedDbRead', 'indexedDbRead', 'indexedDbRead', 'indexedDbInventory'],
  );
});
