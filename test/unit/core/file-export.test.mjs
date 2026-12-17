import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { appendFileBytes, createFileExports } from '../../../src/core/file-export.js';

const origin = 'https://fixture.test';
const limit = 8 * 1024 * 1024;
const bytes = new Uint8Array([1, 2]);

function fixture(t, options = {}) {
  const timers = new Map();
  let changeState;
  const created = [];
  const downloads = {
    onStateChanged: (listener) => {
      changeState = listener;
    },
    onCreated: (listener) => {
      created.push(listener);
      return options.unsubscribe;
    },
    readState: t.mock.fn((_id, listener) => listener(options.state ?? 'complete')),
    readCompletedFile: t.mock.fn(async () => {
      const filename = downloads.save.mock.calls.at(-1)?.arguments[1] ?? 'page-file';
      return { path: '/fixture/' + filename, filename, bytes: 2 };
    }),
    save: t.mock.fn(async () => 42),
  };
  if (options.noOnCreated) downloads.onCreated = undefined;
  const phases = [];
  const verify = t.mock.fn(async () => {
    phases.push('verify');
  });
  const revoke = t.mock.fn(async () => {});
  const prepareUrl = t.mock.fn(async () => {
    phases.push('prepare');
    return { url: 'blob:fixture', revoke };
  });
  const fetcher = t.mock.fn(async () => options.response);
  const exports = createFileExports(
    { downloads, verify, prepareUrl },
    {
      fetcher,
      setTimeout(callback, delay) {
        const id = Symbol('timer');
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    },
  );
  return {
    exports,
    fetcher,
    downloads,
    verify,
    prepareUrl,
    revoke,
    timers,
    changeState,
    phases,
    createDownload: (item) => created.forEach((listener) => listener(item)),
  };
}

function reply(url, { chunks = [bytes], length = null, cancel, read } = {}) {
  const pending = [...chunks];
  const reader = {
    read: read ?? (async () => (pending.length ? { value: pending.shift() } : { done: true })),
    cancel: cancel ?? (async () => {}),
    releaseLock() {},
  };
  return { url, ok: true, headers: { get: () => length }, body: { cancel: reader.cancel, getReader: () => reader } };
}

test('save verifies around URL preparation and waits for the final file even if it completed before the ID arrived', async (t) => {
  const env = fixture(t);
  env.downloads.save.mock.mockImplementation(async () => {
    env.phases.push('save');
    return 42;
  });
  env.downloads.readCompletedFile.mock.mockImplementation(async () => ({
    path: '/fixture/fixture (1)',
    filename: 'fixture (1)',
    bytes: 3,
  }));
  const scope = { origin };
  const file = { chunks: [bytes], bytes: bytes.length };
  const format = { filename: 'fixture', mimeType: 'application/octet-stream' };
  assert.deepEqual(
    await env.exports.save(scope, file, format),
    { downloadId: 42, path: '/fixture/fixture (1)', filename: 'fixture (1)', bytes: 3 },
    'return the browser’s final filename and size rather than the requested values',
  );
  assert.equal(env.verify.mock.callCount(), 2, 'verify scope before and after preparing the URL');
  assert.deepEqual(
    env.phases,
    ['verify', 'prepare', 'verify', 'save'],
    'scope checks bracket URL preparation before saving',
  );
  assert.deepEqual(env.prepareUrl.mock.calls[0].arguments, [[bytes], 2, format.mimeType]);
  assert.deepEqual(env.downloads.save.mock.calls[0].arguments, ['blob:fixture', 'fixture']);
  env.changeState(42, 'complete');
  assert.equal(env.revoke.mock.callCount(), 1, 'revoke exactly once even after a duplicate event');
  assert.equal(env.timers.size, 0);
});

test('the existing listener resolves saves and cleans up after completion, interruption or expiry', async (t) => {
  for (const state of ['complete', 'interrupted', 'expired']) {
    const env = fixture(t, { state: 'in_progress' });
    const waiting = env.exports.save(
      { origin },
      { chunks: [bytes], bytes: 2 },
      {
        filename: 'fixture',
        mimeType: 'application/octet-stream',
      },
    );
    const result = waiting.then(
      (file) => file,
      (error) => error.message,
    );
    await setImmediate();
    env.changeState(9, 'complete');
    env.changeState(42, 'in_progress');
    assert.equal(env.revoke.mock.callCount(), 0);
    const [retention, deadline] = env.timers.values();
    assert.equal(retention.delay, 120_000);
    assert.equal(deadline.delay, 10_000);
    if (state === 'expired') {
      deadline.callback();
      assert.match(await result, /still in progress or its final file could not be confirmed/);
      assert.equal(env.revoke.mock.callCount(), 0, 'report a timeout without revoking an active download');
      retention.callback();
    } else {
      env.changeState(42, state);
      if (state === 'complete') {
        assert.deepEqual(await result, {
          downloadId: 42,
          path: '/fixture/fixture',
          filename: 'fixture',
          bytes: 2,
        });
      } else {
        assert.equal(await result, 'Download 42 was interrupted.');
        assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0);
      }
    }
    env.changeState(42, 'complete');
    assert.equal(env.revoke.mock.callCount(), 1);
    assert.equal(env.timers.size, 0);
  }
});

test('startOnly returns the browser download ID while keeping the blob alive until completion', async (t) => {
  const env = fixture(t, { state: 'in_progress' });
  const started = await env.exports.save(
    { origin, startOnly: true },
    { chunks: [bytes], bytes: 2 },
    { filename: 'fixture', mimeType: 'application/octet-stream' },
  );
  assert.deepEqual(started, { downloadId: 42, started: true });
  assert.equal(env.revoke.mock.callCount(), 0);
  assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0);
  env.changeState(42, 'complete');
  assert.equal(env.revoke.mock.callCount(), 1);
  assert.equal(env.timers.size, 0);
});

test('save rejects empty files and revokes prepared URLs on verification or download failure', async (t) => {
  const env = fixture(t);
  const scope = { origin };
  const format = { filename: 'fixture', mimeType: 'application/octet-stream' };
  await assert.rejects(env.exports.save(scope, { chunks: [], bytes: 0 }, format), /no bytes/, 'reject empty files');
  assert.equal(env.verify.mock.callCount(), 0, 'reject empty data before touching the browser');
  for (const failure of ['verification', 'download']) {
    const attempt = fixture(t);
    const error = new Error(failure);
    const target = failure === 'verification' ? attempt.verify : attempt.downloads.save;
    target.mock.mockImplementationOnce(
      async () => {
        throw error;
      },
      failure === 'verification' ? 1 : 0,
    );
    await assert.rejects(
      attempt.exports.save(scope, { chunks: [bytes], bytes: 2 }, format),
      error,
      'preserve the error',
    );
    assert.equal(attempt.revoke.mock.callCount(), 1, 'revoke URLs from failed saves');
    assert.equal(attempt.timers.size, 0, 'leave no tracking for a failed save');
  }
});

test('download checks the exact destination before fetch and sanitizes names from accepted URLs', async (t) => {
  const invalid = [
    'bad URL',
    'ftp://fixture.test/',
    origin + '/a#b',
    'https://user@fixture.test/',
    'https://:password@fixture.test/',
  ];
  const rejected = fixture(t);
  for (const url of invalid) {
    await assert.rejects(rejected.exports.download({ origin, url }), /exact HTTP\(S\) URL/, `reject ${url}`);
  }
  assert.equal(rejected.fetcher.mock.callCount(), 0, 'make no request to a rejected destination');
  const filenames = [
    ['/', 'ainsep-download'],
    ['/...%20', 'ainsep-download'],
    ['/%ZZ', 'ainsep-%ZZ'],
    ['/files/..ab%2Fc%3F.txt%20?private=1', 'ainsep-ab-c-.txt'],
  ];
  for (const [path, filename] of filenames) {
    const url = 'https://files.test' + path;
    const env = fixture(t, { response: reply(url, { chunks: [new Uint8Array(), bytes] }) });
    const result = await env.exports.download({ origin, url, signal: new AbortController().signal });
    const [[destination, init]] = env.fetcher.mock.calls.map(({ arguments: args }) => args);
    assert.equal(destination, url, 'fetch the exact URL on the other site');
    assert.deepEqual(
      { ...init, signal: Boolean(init.signal) },
      {
        method: 'GET',
        credentials: 'include',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: true,
      },
      'use the constrained request options',
    );
    assert.deepEqual(
      result,
      { downloadId: 42, path: '/fixture/' + filename, filename, bytes: 2 },
      'save only the nonempty bytes under a safe name',
    );
    assert.deepEqual(env.prepareUrl.mock.calls[0].arguments[0], [bytes], 'ignore empty reader chunks');
  }
});

test('download preserves cancellation and rejects failed or redirected responses', async (t) => {
  const url = origin + '/file';
  const network = fixture(t);
  const error = new Error('fetch failed');
  network.fetcher.mock.mockImplementation(async () => {
    throw error;
  });
  await assert.rejects(
    network.exports.download({ origin, url }),
    {
      message: 'The exact download URL could not be fetched. Use the final URL for a redirect.',
      cause: error,
    },
    'explain a non-abort network failure',
  );
  const abort = new AbortController();
  abort.abort(new Error('permission changed'));
  await assert.rejects(
    network.exports.download({ origin, url, signal: abort.signal }),
    abort.signal.reason,
    'report the caller cancellation instead of a network failure',
  );

  const cancel = t.mock.fn(async () => {
    throw error;
  });
  const invalid = [
    { ...reply(url, { cancel }), redirected: true },
    reply(origin + '/different', { cancel }),
    { ...reply(url), ok: false, body: null },
  ];
  for (const response of invalid) {
    const env = fixture(t, { response });
    await assert.rejects(
      env.exports.download({ origin, url }),
      /did not return a downloadable file/,
      'reject an unusable response',
    );
    assert.equal(env.downloads.save.mock.callCount(), 0, 'never save a rejected response');
  }
  assert.equal(cancel.mock.callCount(), 2, 'discard available response bodies despite cancel errors');
});

test('download enforces size limits and releases readers on read errors or cancellation', async (t) => {
  const url = origin + '/file';
  const cancel = t.mock.fn(async () => {
    throw new Error('reader already stopped');
  });
  const oversized = fixture(t, { response: reply(url, { length: limit + 1, cancel }) });
  await assert.rejects(oversized.exports.download({ origin, url }), /8 MiB/, 'reject excessive Content-Length');
  const noBody = fixture(t, { response: { ...reply(url), body: null } });
  await assert.rejects(noBody.exports.download({ origin, url }), /no downloadable file/, 'reject a missing body');
  const invalid = fixture(t, { response: reply(url, { chunks: ['invalid'], cancel }) });
  await assert.rejects(invalid.exports.download({ origin, url }), /invalid file data/, 'reject a non-byte chunk');
  assert.throws(() => appendFileBytes([], bytes, limit), /8 MiB/, 'enforce the aggregate streaming limit');

  for (const done of [true, false]) {
    const abort = new AbortController();
    const response = reply(url, {
      cancel,
      async read() {
        abort.abort(new Error('scope ended'));
        return { done, value: bytes };
      },
    });
    const env = fixture(t, { response });
    await assert.rejects(
      env.exports.download({ origin, url, signal: abort.signal }),
      { message: 'scope ended' },
      'check cancellation both during reading and before saving',
    );
    assert.equal(env.downloads.save.mock.callCount(), 0, 'never save after cancellation');
  }
  assert.equal(cancel.mock.callCount(), 4, 'cancel the oversized body and all three readers');
});

test('file exports use the default fetch and timers when options are omitted', async (t) => {
  const url = origin + '/file';
  const fetcher = t.mock.method(globalThis, 'fetch', async () => reply(url));
  const revoke = t.mock.fn();
  const files = createFileExports({
    verify: async () => {},
    prepareUrl: async () => ({ url: 'blob:fixture', revoke }),
    downloads: {
      onStateChanged() {},
      readState: (_id, listener) => listener('complete'),
      readCompletedFile: async () => ({ path: '/fixture/ainsep-file', filename: 'ainsep-file', bytes: 2 }),
      save: async () => 42,
    },
  });
  assert.deepEqual(
    await files.download({ origin, url }),
    { downloadId: 42, path: '/fixture/ainsep-file', filename: 'ainsep-file', bytes: 2 },
    'download through the default fetch',
  );
  assert.equal(fetcher.mock.callCount(), 1, 'fetch once');
  assert.equal(revoke.mock.callCount(), 1, 'finish the immediately completed download');
});

test('aborting a save stops waiting while a late interruption still releases the blob', async (t) => {
  for (const early of [false, true]) {
    const env = fixture(t, { state: 'in_progress' });
    const abort = new AbortController();
    if (early) abort.abort();
    const result = assert.rejects(
      env.exports.save(
        { origin, signal: abort.signal },
        { chunks: [bytes], bytes: 2 },
        { filename: 'a', mimeType: 'text/plain' },
      ),
      { name: 'AbortError' },
    );
    await setImmediate();
    abort.abort();
    await result;
    env.changeState(42, 'interrupted');
    assert.equal(env.revoke.mock.callCount(), 1);
  }
});

test('a page-started download is attributed to the action and reported as a completed file', async (t) => {
  const page = origin + '/page';
  const cases = [
    [{ tabId: 7, documentUrl: page, destination: origin + '/report' }, { id: 5, url: origin + '/report' }],
    [{ tabId: 7, documentUrl: page, destination: origin + '/report' }, { id: 5, finalUrl: origin + '/report' }],
    [{ tabId: 7, documentUrl: page }, { id: 5, tabId: 7 }],
    [{ tabId: 7, documentUrl: page }, { id: 5, tabId: -1, referrer: page }],
    [{ tabId: 7, documentUrl: page + '?x=1' }, { id: 5, referrer: page + '?x=2' }],
    [{ tabId: 7, documentUrl: page }, { id: 5, referrer: page + '#hash' }],
  ];
  for (const [scope, item] of cases) {
    const env = fixture(t, { state: 'in_progress' });
    const watch = env.exports.watchStartedDownload(scope);
    env.createDownload(item);
    const result = watch.finish({});
    await setImmediate();
    [...env.timers.values()].find(({ delay }) => delay === 1000).callback();
    await setImmediate();
    env.changeState(5, 'complete');
    assert.deepEqual(
      await result,
      { download: { downloadId: 5, path: '/fixture/page-file', filename: 'page-file', bytes: 2 } },
      'report the completed file for an attributed download',
    );
    assert.equal(env.timers.size, 0, 'clear the start window and retention after completion');
  }
});

test('page-started downloads from another tab, extension saves or unrelated documents are ignored', async (t) => {
  const env = fixture(t);
  const watch = env.exports.watchStartedDownload({
    tabId: 7,
    documentUrl: origin + '/page',
    destination: origin + '/report',
  });
  for (const item of [
    undefined,
    { id: 1, url: origin + '/report', byExtensionId: 'extension' },
    { id: 2, url: origin + '/report', tabId: 8 },
    { id: 3, url: origin + '/other', referrer: 'https://unrelated.test/page' },
    { id: 4, url: origin + '/other', referrer: 'not a URL' },
    { id: 9, url: origin + '/other' },
  ]) {
    env.createDownload(item);
  }
  const noDocument = env.exports.watchStartedDownload({ tabId: 7 });
  const unbound = noDocument.finish({});
  const pending = watch.finish({});
  env.createDownload({ id: 7, url: origin + '/other', referrer: origin + '/elsewhere' });
  for (const { callback } of [...env.timers.values()]) callback();
  assert.deepEqual(await pending, {}, 'report nothing when no download is attributed to the action');
  assert.deepEqual(await unbound, {}, 'require a document URL for referrer attribution');

  const empty = fixture(t, { noOnCreated: true });
  const unwatched = empty.exports.watchStartedDownload({ tabId: 7 });
  const waiting = unwatched.finish({});
  [...empty.timers.values()].at(-1).callback();
  assert.deepEqual(await waiting, {}, 'finish cleanly when the browser exposes no created event');
  assert.equal(empty.downloads.readCompletedFile.mock.callCount(), 0);
});

test('simultaneous matching downloads report uncertainty instead of choosing one', async (t) => {
  const env = fixture(t);
  const watch = env.exports.watchStartedDownload({ tabId: 7, documentUrl: origin + '/page' });
  env.createDownload({ id: 5, url: origin + '/a', tabId: 7 });
  env.createDownload({ id: 6, url: origin + '/b', tabId: 7 });
  env.createDownload({ id: 6, url: origin + '/b', tabId: 7 });
  assert.deepEqual(await watch.finish(), { download: { uncertain: true, downloadIds: [5, 6] } });
  assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0, 'read no file when the download is ambiguous');
  assert.equal(env.timers.size, 0);
});

test('a competing download that starts after the first match reports uncertainty instead of the first file', async (t) => {
  const env = fixture(t, { state: 'in_progress' });
  const watch = env.exports.watchStartedDownload({ tabId: 7, documentUrl: origin + '/page' });
  env.createDownload({ id: 5, url: origin + '/a', tabId: 7 });
  const pending = watch.finish({});
  await setImmediate();
  assert.equal(env.downloads.readCompletedFile.mock.callCount(), 0, 'do not commit to the first match');
  env.createDownload({ id: 6, url: origin + '/b', tabId: 7 });
  // A first-match implementation has already resolved on download 5 and left its completion timers behind.
  for (const { callback } of [...env.timers.values()]) callback();
  assert.deepEqual(await pending, { download: { uncertain: true, downloadIds: [5, 6] } });
});

test('an interrupted, expired or cancelled page download reports uncertainty', async (t) => {
  for (const outcome of ['interrupted', 'expired', 'abort']) {
    const env = fixture(t, { state: 'in_progress' });
    const abort = new AbortController();
    const watch = env.exports.watchStartedDownload({
      tabId: 7,
      documentUrl: origin + '/page',
      destination: origin + '/report',
      signal: abort.signal,
    });
    env.createDownload({ id: 5, url: origin + '/report' });
    const pending = watch.finish({});
    await setImmediate();
    [...env.timers.values()].find(({ delay }) => delay === 1000).callback();
    await setImmediate();
    if (outcome === 'abort') abort.abort(new Error('task stopped'));
    else if (outcome === 'expired') [...env.timers.values()].find(({ delay }) => delay === 10_000).callback();
    else env.changeState(5, 'interrupted');
    const { download } = await pending;
    assert.equal(download.downloadId, 5);
    assert.equal(download.uncertain, true, 'mark an unconfirmed download as uncertain');
    const expected = { interrupted: /interrupted/, expired: /still in progress/, abort: /task stopped/ };
    assert.match(download.observed, expected[outcome]);
    [...env.timers.values()].find(({ delay }) => delay === 120_000)?.callback();
    assert.equal(env.timers.size, 0);
  }
});

test('a navigated action stops the download watch once without waiting', async (t) => {
  const unsubscribe = t.mock.fn();
  const env = fixture(t, { unsubscribe });
  const watch = env.exports.watchStartedDownload({ tabId: 7, documentUrl: origin + '/page' });
  assert.deepEqual(await watch.finish({ navigated: true }), {}, 'skip the download wait after a navigation');
  watch.stop();
  assert.equal(unsubscribe.mock.callCount(), 1, 'remove the created listener exactly once');
  assert.equal(env.timers.size, 0, 'clear the start window');
});
