import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createFileExports } from '../../../src/core/file-export.js';

const origin = 'https://fixture.test';
const page = origin + '/page';
const report = origin + '/report';
const blob = `blob:${origin}/5b8a`;
const file = { path: '/fixture/page-file', filename: 'page-file', bytes: 2 };

function fixture(t, { state = 'in_progress', noOnCreated } = {}) {
  const timers = new Map();
  const listeners = new Set();
  let changeState;
  const unsubscribe = t.mock.fn();
  const downloads = {
    onStateChanged: (listener) => {
      changeState = listener;
    },
    onCreated: noOnCreated
      ? undefined
      : (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
            unsubscribe();
          };
        },
    readState: (_id, listener) => listener(state),
    readCompletedFile: t.mock.fn(async () => file),
  };
  const exports = createFileExports(
    { downloads, verify: async () => {}, prepareUrl: async () => {} },
    {
      setTimeout(callback, delay) {
        const timer = {};
        timers.set(timer, { callback, delay });
        return timer;
      },
      clearTimeout: (timer) => timers.delete(timer),
    },
  );
  const watch = exports.watchStartedDownload;
  const delays = () => [...timers.values()].map(({ delay }) => delay);
  async function expire(delay) {
    const [timer, { callback }] = [...timers].find(([, entry]) => entry.delay === delay);
    timers.delete(timer);
    callback();
    await setImmediate();
  }
  return {
    watch,
    downloads,
    unsubscribe,
    timers,
    delays,
    expire,
    create: (item) => [...listeners].forEach((listen) => listen(item)),
    change: (id, next) => changeState(id, next),
  };
}

test('a page-started download is attributed to the action and reported as a completed file', async (t) => {
  const cases = [
    ['destination', { destination: report }, { url: report }],
    ['redirected destination', { destination: report }, { url: page, finalUrl: report }],
    ['referring page', {}, { url: report, referrer: page + '?x=2' }],
    ['referrer reduced to its site', {}, { url: 'https://files.test/a', referrer: origin + '/' }],
    ['file that the page built', {}, { url: blob }],
    ['data URL', {}, { url: 'data:text/csv,a' }],
  ];
  for (const [name, scope, item] of cases) {
    const env = fixture(t);
    const watch = env.watch({ origin, ...scope });
    env.create({ id: 5, ...item });
    const result = watch.finish();
    await env.expire(1200);
    env.change(5, 'complete');
    assert.deepEqual(await result, { download: { downloadId: 5, ...file } }, name);
    assert.equal(env.timers.size, 0, 'clear the start window and retention after completion');
  }
});

test('extension saves and downloads from other sites are ignored', async (t) => {
  const env = fixture(t);
  const watch = env.watch({ origin, destination: report });
  for (const item of [
    undefined,
    { id: 1, url: report, byExtensionId: 'extension' },
    { id: 2, url: origin + '/other', referrer: 'https://unrelated.test/page' },
    { id: 3, url: origin + '/other', referrer: 'not a URL' },
    { id: 4, url: origin + '/other' },
    { id: 6, url: 'blob:https://unrelated.test/5b8a' },
    { id: 7, url: blob, referrer: 'https://unrelated.test/page' },
  ]) {
    env.create(item);
  }
  const pending = watch.finish();
  await env.expire(1000);
  assert.deepEqual(await pending, {}, 'report nothing when no download is attributed to the action');
  assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0);

  const empty = fixture(t, { noOnCreated: true });
  const waiting = empty.watch({ origin }).finish();
  await empty.expire(300);
  assert.deepEqual(await waiting, {}, 'finish cleanly when the browser exposes no created event');
});

test('the wait starts after dispatch and depends on what the control is likely to do', async (t) => {
  const env = fixture(t);
  const watch = env.watch({ origin });
  assert.deepEqual(env.delays(), [], 'page scripts do not use up the window');
  const pending = watch.finish();
  assert.deepEqual(env.delays(), [300], 'an ordinary control waits briefly');
  env.create({ id: 5, url: report, referrer: page });
  assert.deepEqual(env.delays(), [1200], 'a match leaves time for a competing download');
  await env.expire(1200);
  env.change(5, 'complete');
  assert.equal((await pending).download.downloadId, 5);

  const link = fixture(t);
  const linked = link.watch({ origin, destination: report });
  const waiting = linked.finish();
  assert.deepEqual(link.delays(), [1000], 'a server gets longer to answer');
  linked.stop();
  assert.deepEqual(await waiting, {});
});

test('simultaneous matching downloads report uncertainty instead of choosing one', async (t) => {
  for (const late of [false, true]) {
    const env = fixture(t, { state: 'complete' });
    const watch = env.watch({ origin });
    env.create({ id: 5, url: origin + '/a', referrer: page });
    env.create({ id: 5, url: origin + '/a', referrer: page });
    const early = late && watch.finish();
    if (late) {
      await setImmediate();
      assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0, 'do not commit to the first match');
    }
    env.create({ id: 6, url: origin + '/b', referrer: page });
    const { download } = await (early || watch.finish());
    assert.deepEqual([download.uncertain, download.downloadIds], [true, [5, 6]]);
    assert.match(download.observed, /browser_wait/);
    assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0, 'read no file when the download is ambiguous');
    assert.equal(env.timers.size, 0);
  }
});

test('an interrupted, expired or cancelled page download reports uncertainty', async (t) => {
  const expected = { interrupted: /interrupted/, expired: /still in progress/, abort: /task stopped/ };
  for (const [outcome, observed] of Object.entries(expected)) {
    const env = fixture(t);
    const abort = new AbortController();
    const watch = env.watch({ origin, destination: report, signal: abort.signal });
    env.create({ id: 5, url: report });
    const pending = watch.finish();
    await env.expire(1200);
    if (outcome === 'abort') abort.abort(new Error('task stopped'));
    else if (outcome === 'expired') await env.expire(10_000);
    else env.change(5, 'interrupted');
    const { download } = await pending;
    assert.equal(download.downloadId, 5);
    assert.equal(download.uncertain, true, 'mark an unconfirmed download as uncertain');
    assert.match(download.observed, observed);
    if (outcome !== 'interrupted') await env.expire(120_000);
    assert.equal(env.timers.size, 0);
  }
});

test('stopping or cancelling the watch ends the wait and removes the listener once', async (t) => {
  const abort = new AbortController();
  for (const [scope, end] of [
    [{}, (watch) => watch.stop()],
    [{ signal: abort.signal }, () => abort.abort()],
  ]) {
    const env = fixture(t);
    const watch = env.watch({ origin, ...scope });
    const pending = watch.finish();
    end(watch);
    assert.deepEqual(await pending, {});
    watch.stop();
    assert.deepEqual(await watch.finish(), {}, 'a stopped watch does not wait again');
    assert.equal(env.unsubscribe.mock.callCount(), 1, 'remove the created listener exactly once');
    assert.equal(env.timers.size, 0, 'clear the start window');
  }
});

test('a clicked destination wins over concurrent origin and timing matches', async (t) => {
  const env = fixture(t, { state: 'complete' });
  const originWatch = env.watch({ origin });
  const linkWatch = env.watch({ origin, destination: report });
  const timingWatch = env.watch({ origin: 'https://other.test' });
  for (const item of [
    { id: 5, url: 'data:text/plain,report', finalUrl: report },
    { id: 5, url: page, finalUrl: report, referrer: page },
  ]) {
    env.create(item);
  }
  const receipts = [originWatch, linkWatch, timingWatch].map((watch) => watch.finish());
  for (const delay of env.delays()) await env.expire(delay);
  assert.deepEqual(await Promise.all(receipts), [{}, { download: { downloadId: 5, ...file } }, {}]);
  assert.equal(env.downloads.readCompletedFile.mock.callCount(), 1);
});

test('equally strong concurrent watches each report the same download as uncertain', async (t) => {
  for (const scope of [{ origin }, { origin, destination: report }]) {
    const env = fixture(t, { state: 'complete' });
    const watches = [env.watch(scope), env.watch(scope)];
    env.create({ id: 5, url: report, referrer: page });
    const receipts = watches.map((watch) => watch.finish());
    for (const delay of env.delays()) await env.expire(delay);
    for (const { download } of await Promise.all(receipts)) {
      assert.deepEqual([download.uncertain, download.downloadId], [true, 5]);
      assert.match(download.observed, /browser_wait/);
    }
    assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0);
  }
});
