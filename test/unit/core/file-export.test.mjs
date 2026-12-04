import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFileBytes, createFileExports } from '../../../src/core/file-export.js';

const origin = 'https://fixture.test';
const limit = 8 * 1024 * 1024;
const bytes = new Uint8Array([1, 2]);

function fixture(t, options = {}) {
  const timers = new Map();
  let changeState;
  const downloads = {
    onStateChanged: (listener) => {
      changeState = listener;
    },
    readState: t.mock.fn((id, listener) => listener(options.state)),
    save: t.mock.fn(async () => 42),
  };
  const verify = t.mock.fn(async () => {});
  const revoke = t.mock.fn(async () => {});
  const prepareUrl = t.mock.fn(async () => ({ url: 'blob:fixture', revoke }));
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
  return { exports, fetcher, downloads, verify, prepareUrl, revoke, timers, changeState };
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

test('save verifies around URL preparation and releases downloads on completion, interruption, or expiry', async (t) => {
  for (const outcome of ['already complete', 'interrupted', 'expiry']) {
    const state = outcome === 'already complete' ? 'complete' : 'in_progress';
    const env = fixture(t, { state });
    const scope = { origin };
    const file = { chunks: [bytes], bytes: bytes.length };
    const format = { filename: 'fixture', mimeType: 'application/octet-stream' };
    assert.deepEqual(
      await env.exports.save(scope, file, format),
      { downloadId: 42, filename: 'fixture', bytes: 2 },
      `return the id and byte count for ${outcome}`,
    );
    assert.equal(env.verify.mock.callCount(), 2, 'verify scope before and after preparing the URL');
    assert.deepEqual(env.prepareUrl.mock.calls[0].arguments, [[bytes], 2, format.mimeType], 'prepare exact bytes');
    assert.deepEqual(env.downloads.save.mock.calls[0].arguments, ['blob:fixture', 'fixture'], 'save the prepared URL');
    if (outcome === 'interrupted') env.changeState(42, 'interrupted');
    if (outcome === 'expiry') {
      const [timer] = env.timers.values();
      assert.equal(timer.delay, 120_000, 'expire the prepared URL after two minutes');
      timer.callback();
    }
    env.changeState(42, 'complete');
    assert.equal(env.revoke.mock.callCount(), 1, 'revoke exactly once, including after duplicate events');
    assert.equal(env.timers.size, 0, 'clear the revocation timer');
  }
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
    assert.deepEqual(result, { downloadId: 42, filename, bytes: 2 }, 'save only the nonempty bytes under a safe name');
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
      save: async () => 42,
    },
  });
  assert.deepEqual(
    await files.download({ origin, url }),
    { downloadId: 42, filename: 'ainsep-file', bytes: 2 },
    'download through the default fetch',
  );
  assert.equal(fetcher.mock.callCount(), 1, 'fetch once');
  assert.equal(revoke.mock.callCount(), 1, 'finish the immediately completed download');
});
