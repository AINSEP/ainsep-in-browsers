import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { controllerFixture, owner } from './fixture.mjs';

const site = 'https://news.test';
const addresses = (count) => Array.from({ length: count }, (_, index) => `${site}/${index + 1}`);

// Opened tabs get IDs from 100 up, in the order in which they were opened. Load polls run at once.
async function pagesFixture(t, { read = () => {} } = {}) {
  const timers = new Set();
  const pages = new Map();
  const reads = [];
  const options = {
    setTimeout(callback, delay) {
      const timer = { callback, delay };
      if (delay === 125) setImmediate(callback);
      else timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => timers.delete(timer),
  };
  const fixture = await controllerFixture(t, {}, options);
  const { browser, controller } = fixture;
  const sharedTab = browser.tab;
  const load = { open: 0, most: 0 };
  browser.openBackgroundTab = async (url) => {
    const id = 100 + pages.size;
    pages.set(id, { id, url, status: 'complete', windowId: 1 });
    load.most = Math.max(load.most, ++load.open);
    return { id };
  };
  browser.tab = async (id) => pages.get(id) ?? sharedTab(id);
  browser.frames = async (id) => [
    { frameId: 0, documentId: `document-${id}`, documentLifecycle: 'active', url: pages.get(id).url },
  ];
  browser.pageText = async (id, _documentId, { maxChars }) => {
    load.open--;
    reads.push({ id, maxChars });
    await read(id);
    return { title: `Page ${id}`, text: `Text of ${pages.get(id).url}` };
  };
  const open = (args, signal) => controller.call(owner, 'browser_open', { args, signal });
  // A page with an open dialog never answers. Only its own time limit ends the read.
  const neverAnswers = () =>
    new Promise(() => {
      setImmediate(() => [...timers].filter(({ delay }) => delay === 45_000).forEach(({ callback }) => callback()));
    });
  return { ...fixture, pages, reads, load, open, neverAnswers };
}

test('several addresses are opened and read in one call, and reported in the order they were given', async (t) => {
  const { open, reads, load } = await pagesFixture(t);
  const urls = addresses(10);
  const reply = await open({ urls, read: 'text' });
  assert.equal(reply.complete, true);
  assert.equal(reply.untrustedPageContent, true);
  assert.deepEqual(
    reply.entries.map(({ page, url, text }) => ({ page, url, text })),
    urls.map((url, index) => ({ page: index + 1, url, text: `Text of ${url}` })),
  );
  assert.deepEqual(reply.entries[0], {
    page: 1,
    url: urls[0],
    tabId: 100,
    opened: true,
    shared: true,
    grouped: false,
    title: 'Page 100',
    text: `Text of ${urls[0]}`,
    untrustedPageContent: true,
  });
  assert.deepEqual(
    new Set(reads.map(({ maxChars }) => maxChars)),
    new Set([12_800]),
    'share the text between the pages',
  );
  assert.equal(load.most, 4, 'load a few pages at a time');
});

test('each page keeps a useful amount of text, and the caller can choose the length', async (t) => {
  const { open, reads } = await pagesFixture(t);
  await open({ urls: addresses(200), read: 'text' });
  assert.equal(reads.at(-1).maxChars, 1000);
  await open({ urls: addresses(2), read: 'text', maxChars: 5000 });
  assert.equal(reads.at(-1).maxChars, 5000);
});

test('several addresses can be opened without reading them', async (t) => {
  const { open, reads } = await pagesFixture(t);
  assert.deepEqual(await open({ urls: addresses(1) }), {
    complete: true,
    entries: [{ page: 1, url: `${site}/1`, tabId: 100, opened: true, shared: true, grouped: false }],
  });
  assert.deepEqual(reads, []);
});

test('a page that fails is reported on its own and the others are still read', async (t) => {
  const { open, browser, neverAnswers } = await pagesFixture(t, { read: (id) => id === 100 && neverAnswers() });
  const access = browser.hasAccess;
  browser.hasAccess = async (url) => url.hostname !== 'denied.test' && access(url);
  const [stuck, denied, good] = [`${site}/stuck`, 'https://denied.test/', `${site}/good`];
  const { complete, entries } = await open({ urls: [stuck, 'chrome://settings', denied, good], read: 'text' });
  assert.equal(complete, false);
  assert.deepEqual(entries[0], {
    page: 1,
    url: stuck,
    tabId: 100,
    opened: true,
    shared: true,
    grouped: false,
    error: 'The page did not answer. A dialog may be open in it.',
    errorDetails: { code: 'TIMEOUT', retryable: false },
  });
  assert.deepEqual(entries[1], {
    page: 2,
    url: '',
    opened: false,
    shared: false,
    error: 'Open a page the browser allows.',
  });
  assert.equal(entries[2].url, denied);
  assert.equal(entries[2].opened, true);
  assert.equal(entries[2].shared, false);
  assert.equal(entries[3].text, `Text of ${good}`);
});

test('cancelling or stopping opens no further pages', async (t) => {
  for (const [interrupt, message] of [
    ['cancel', 'This operation was aborted'],
    ['stop', 'The task stopped.'],
  ]) {
    const abort = new AbortController();
    const end = () => (interrupt === 'stop' ? fixture.controller.stop() : abort.abort());
    const fixture = await pagesFixture(t, { read: end });
    await assert.rejects(fixture.open({ urls: addresses(12), read: 'text' }, abort.signal), { message });
    assert.ok(fixture.pages.size <= 4, `${interrupt} left ${fixture.pages.size} tabs`);
  }
});

test('one address can be opened and read, and is reported at the address it ended up at', async (t) => {
  const { open, browser, pages, reads } = await pagesFixture(t);
  const lookup = browser.tab;
  let lookups = 0;
  browser.tab = async (id) => {
    // The first two lookups share the tab. The page is still loading then, and redirects before it is done.
    if (id === 100) {
      const loading = ++lookups <= 3;
      Object.assign(pages.get(id), {
        status: loading ? 'loading' : 'complete',
        url: loading ? `${site}/start` : `${site}/landing?private=1`,
      });
    }
    return lookup(id);
  };
  const reply = await open({ url: `${site}/start`, read: 'text', maxChars: 2000 });
  assert.equal(reply.url, `${site}/landing?private=1`);
  assert.equal(reply.text, `Text of ${site}/landing?private=1`);
  assert.deepEqual(reads, [{ id: 100, maxChars: 2000 }]);
});

test('an opened page can be used as soon as its hung text read times out or is cancelled', async (t) => {
  for (const cancelled of [false, true]) {
    const abort = new AbortController();
    const late = Promise.withResolvers();
    const env = await pagesFixture(t);
    const { pageText } = env.browser;
    env.browser.pageText = async () => {
      env.browser.pageText = pageText;
      if (cancelled) abort.abort(new Error('Read cancelled'));
      else void env.neverAnswers();
      return late.promise;
    };
    env.browser.readFile = t.mock.fn();
    const opening = env.open({ url: site, read: 'text' }, abort.signal);
    if (cancelled) await assert.rejects(opening, /Read cancelled/);
    else assert.equal((await opening).errorDetails.code, 'TIMEOUT');
    const next = await env.call('browser_page_text', { tabId: 100 });
    assert.equal(next.title, 'Page 100');
    late.resolve({ pdf: true });
    await nextTurn();
    assert.equal(env.browser.readFile.mock.callCount(), 0, 'a late reply cannot start a PDF fetch');
  }
});
