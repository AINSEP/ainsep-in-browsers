import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createPrivateTabs, privateFetch } from '../../../src/webext/private-tabs.js';

const url = 'https://site.test/statement.pdf';
const bytes = Uint8Array.of(1, 2, 3, 250);

// Runs each injected step here, as the browser would in the tab.
function browser({ incognito = true } = {}) {
  const get = async () => ({ incognito });
  const executeScript = async ({ func, args }) => [{ result: await func(...args) }];
  return { tabs: { get }, scripting: { executeScript } };
}

function clicks(t, clicked) {
  const before = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      click() {
        clicked(this);
      },
    }),
  };
  t.after(() => (globalThis.document = before));
}

function downloads() {
  const listeners = new Set();
  return {
    listeners,
    create: (item) => {
      for (const listen of listeners) listen(item);
    },
    onCreated(listen) {
      listeners.add(listen);
      return () => listeners.delete(listen);
    },
  };
}

test('a normal tab keeps the ordinary download path', async () => {
  assert.equal(await createPrivateTabs(browser({ incognito: false }), downloads())(7), undefined);
  assert.equal(await createPrivateTabs({}, downloads())(7), undefined);
});

test('a private tab reads a file with its own sign-ins', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () => {
    return new Response(bytes, { headers: { 'content-type': 'application/pdf' } });
  });
  const tab = await createPrivateTabs(browser(), downloads())(7);
  const response = await tab.fetch(url);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  assert.equal(response.anonymous, undefined);
  assert.deepEqual(request.mock.calls[0].arguments, [url, { credentials: 'include', cache: 'no-store' }]);
  request.mock.mockImplementation(async () => new Response('', { status: 403 }));
  assert.equal((await tab.fetch(url)).status, 403);
  assert.equal(globalThis.ainsepTabFiles.size, 0, 'the tab keeps no file afterwards');
});

test('an address the private tab cannot read is fetched with no sign-ins at all', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('blocked');
  });
  const fetcher = t.mock.fn(async () => new Response(bytes));
  const response = await privateFetch(browser(), 7, fetcher)(url);
  assert.equal(response.anonymous, true);
  assert.equal(fetcher.mock.calls[0].arguments[1].credentials, 'omit');
  const abort = new AbortController();
  abort.abort(new Error('stopped'));
  await assert.rejects(privateFetch(browser(), 7, fetcher)(url, { signal: abort.signal }), abort.signal.reason);
  for (const result of [[], [{}], [{ result: { ok: false } }]]) {
    const api = { scripting: { executeScript: async () => result } };
    assert.equal((await privateFetch(api, 7, fetcher)(url)).anonymous, true);
  }
});

test('a private tab starts its own download and reports its ID', async (t) => {
  const port = downloads();
  const saved = [];
  clicks(t, (anchor) => {
    saved.push([anchor.href, anchor.download]);
    port.create({ id: 1, url: 'https://other.test/' });
    port.create({ id: 42, url: anchor.href });
  });
  const tab = await createPrivateTabs(browser(), port)(7);
  const file = { chunks: [bytes], filename: 'statement.pdf', mimeType: 'application/pdf' };
  const { downloadId, revoke } = await tab.start(file);
  assert.equal(downloadId, 42);
  assert.match(saved[0][0], /^blob:/);
  assert.equal(saved[0][1], 'statement.pdf');
  assert.equal(port.listeners.size, 0);
  assert.deepEqual(new Uint8Array(await (await fetch(saved[0][0])).arrayBuffer()), bytes);
  await revoke();
  await assert.rejects(fetch(saved[0][0]), TypeError);
});

test('a private download the browser never announces saves nothing elsewhere', async (t) => {
  clicks(t, () => {});
  const port = downloads();
  const timers = [];
  const options = { setTimeout: (expire) => timers.push(expire), clearTimeout: () => {} };
  const tab = await createPrivateTabs(browser(), port, options)(7);
  const saving = tab.start({ chunks: [bytes], filename: 'a', mimeType: 'text/plain' });
  const refused = assert.rejects(saving, /nothing was saved/);
  while (!timers.length) await setImmediate();
  timers[0]();
  await refused;
  assert.equal(port.listeners.size, 0);
  assert.equal(globalThis.ainsepTabFiles.size, 0);
});
