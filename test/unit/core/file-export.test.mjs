import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  appendFileBytes,
  artifactBytes,
  artifactFile,
  artifactText,
  createArtifacts,
  createFileExports,
  formatResults,
  requireUsableArtifact,
} from '../../../src/core/file-export.js';

const origin = 'https://fixture.test';
// Larger than the former export ceiling.
const large = 9 * 1024 * 1024;
const bytes = new Uint8Array([1, 2]);

function fixture(t, options = {}) {
  const timers = new Map();
  let changeState;
  const downloads = {
    onStateChanged: (listener) => {
      changeState = listener;
    },
    readState: t.mock.fn((_id, listener) => listener(options.state ?? 'complete')),
    readCompletedFile: t.mock.fn(async () => {
      const filename = downloads.save.mock.calls[0].arguments[1];
      return { path: '/fixture/' + filename, filename, bytes: 2 };
    }),
    save: t.mock.fn(async () => 42),
  };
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
  return { exports, fetcher, downloads, verify, prepareUrl, revoke, timers, changeState, phases };
}

function reply(url, { chunks = [bytes], length = null, type = null, cancel, read } = {}) {
  const pending = [...chunks];
  const reader = {
    read: read ?? (async () => (pending.length ? { value: pending.shift() } : { done: true })),
    cancel: cancel ?? (async () => {}),
    releaseLock() {},
  };
  const headers = { get: (name) => (name === 'content-type' ? type : length) };
  return { url, ok: true, headers, body: { cancel: reader.cancel, getReader: () => reader } };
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
    {
      downloadId: 42,
      path: '/fixture/fixture (1)',
      filename: 'fixture (1)',
      bytes: 3,
      fileId: null,
      mimeType: format.mimeType,
      complete: true,
    },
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
    assert.equal(retention.delay, 3_600_000);
    assert.equal(deadline.delay, 10_000);
    if (state === 'expired') {
      deadline.callback();
      const pending = await result;
      assert.deepEqual([pending.downloadId, pending.pending, pending.complete], [42, true, false]);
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
          fileId: null,
          mimeType: 'application/octet-stream',
          complete: true,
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
  assert.deepEqual(started, {
    downloadId: 42,
    started: true,
    fileId: null,
    filename: 'fixture',
    bytes: 2,
    mimeType: 'application/octet-stream',
    complete: false,
  });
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
  assert.equal(env.verify.mock.callCount(), 0, 'reject invalid sizes before touching the browser');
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
  const invalid = ['bad URL', 'chrome://settings', 'javascript:void 0'];
  const rejected = fixture(t);
  for (const url of invalid) {
    await assert.rejects(rejected.exports.download({ origin, url }), /browser allows/, `reject ${url}`);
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
        redirect: 'follow',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: true,
      },
      'use the constrained request options',
    );
    assert.deepEqual(
      result,
      {
        downloadId: 42,
        path: '/fixture/' + filename,
        filename,
        bytes: 2,
        mimeType: 'application/octet-stream',
        complete: true,
      },
      'save only the nonempty bytes under a safe name',
    );
    assert.deepEqual(env.prepareUrl.mock.calls[0].arguments[0], [bytes], 'ignore empty reader chunks');
  }
});

test('download preserves cancellation, follows redirects and rejects failed responses', async (t) => {
  const url = origin + '/file';
  const network = fixture(t);
  const error = new Error('fetch failed');
  network.fetcher.mock.mockImplementation(async () => {
    throw error;
  });
  await assert.rejects(
    network.exports.download({ origin, url }),
    {
      message: 'The download URL could not be fetched.',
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
  const redirected = fixture(t, { response: { ...reply(origin + '/moved'), redirected: true } });
  assert.equal((await redirected.exports.download({ origin, url })).bytes, 2);
  const invalid = [
    { ...reply(url, { cancel }), ok: false },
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
  assert.equal(cancel.mock.callCount(), 1, 'discard available response bodies despite cancel errors');
});

test('a download of any size is saved, and one that stops arriving is abandoned', async (t) => {
  const url = origin + '/file';
  const sized = fixture(t, { response: reply(url, { length: large, chunks: [new Uint8Array(large)] }) });
  await sized.exports.download({ origin, url });
  assert.equal(sized.prepareUrl.mock.calls[0].arguments[1], large);
  assert.equal(sized.timers.size, 0, 'no stall timer outlives the download');

  const stalled = fixture(t, {
    response: reply(url, {
      async read() {
        const [stall] = stalled.timers.values();
        assert.equal(stall.delay, 120_000);
        stall.callback();
        return { value: bytes };
      },
    }),
  });
  await assert.rejects(stalled.exports.download({ origin, url }), { name: 'TimeoutError' });
  assert.equal(stalled.downloads.save.mock.callCount(), 0);
  assert.equal(stalled.timers.size, 0);
});

test('download releases readers on read errors or cancellation', async (t) => {
  const url = origin + '/file';
  const cancel = t.mock.fn(async () => {
    throw new Error('reader already stopped');
  });
  const noBody = fixture(t, { response: { ...reply(url), body: null } });
  await assert.rejects(noBody.exports.download({ origin, url }), /no downloadable file/, 'reject a missing body');
  const invalid = fixture(t, { response: reply(url, { chunks: ['invalid'], cancel }) });
  await assert.rejects(invalid.exports.download({ origin, url }), /invalid file data/, 'reject a non-byte chunk');
  assert.equal(appendFileBytes([], bytes, large), large + bytes.length, 'streamed bytes only add up');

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
  assert.equal(cancel.mock.callCount(), 3, 'cancel all three readers');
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
    {
      downloadId: 42,
      path: '/fixture/ainsep-file',
      filename: 'ainsep-file',
      bytes: 2,
      mimeType: 'application/octet-stream',
      complete: true,
    },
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

test('artifact stores keep portable IDs and metadata separate for each session', () => {
  const defaults = createArtifacts();
  const generated = defaults.add('owner', { name: 'generated.txt' });
  assert.match(generated.id, /^[a-f0-9-]{36}$/, 'the default ID source makes portable IDs');
  assert.equal(typeof generated.createdAt, 'number', 'the default clock stamps entries');
  let sequence = 0;
  const artifacts = createArtifacts({
    newId: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    now: () => 5,
  });
  const first = artifacts.add('owner-a', {
    name: 'report.csv',
    mimeType: 'text/csv',
    chunks: [bytes],
    bytes: 2,
    source: 'download',
  });
  const second = artifacts.add('owner-b', {
    name: 'report.csv',
    mimeType: 'text/csv',
    data: 'AQI=',
    bytes: 2,
    source: 'attachment',
    tabId: 3,
  });
  const extra = artifacts.add('owner-a', {
    name: 'notes.txt',
    mimeType: 'text/plain',
    data: 'Zml4',
    bytes: 3,
    source: 'attachment',
  });
  assert.notEqual(first.id, second.id, 'identical names still get distinct IDs');
  assert.equal(artifacts.get('owner-a', second.id), undefined, 'another session cannot read the ID');
  assert.equal(artifacts.get('owner-b', first.id), undefined);
  assert.deepEqual(artifacts.list('owner-a'), [
    {
      id: extra.id,
      name: 'notes.txt',
      mimeType: 'text/plain',
      bytes: 3,
      source: 'attachment',
      state: 'complete',
      createdAt: 5,
    },
    {
      id: first.id,
      name: 'report.csv',
      mimeType: 'text/csv',
      bytes: 2,
      source: 'download',
      state: 'complete',
      createdAt: 5,
    },
  ]);
  assert.deepEqual(artifacts.list('owner-b'), [
    {
      id: second.id,
      name: 'report.csv',
      mimeType: 'text/csv',
      bytes: 2,
      source: 'attachment',
      state: 'complete',
      createdAt: 5,
      tabId: 3,
    },
  ]);
  assert.equal(artifacts.update(first.id, { state: 'pending' }).state, 'pending');
  assert.equal(artifacts.update('missing', {}), undefined);
  artifacts.dropWhere('owner-a', (entry) => entry.source === 'download');
  assert.equal(artifacts.get('owner-a', first.id), undefined);
  assert.ok(artifacts.get('owner-a', extra.id), 'a non-matching artifact stays');
  assert.ok(artifacts.get('owner-b', second.id), 'another owner is untouched');
  artifacts.dropOwner('owner-b');
  assert.deepEqual(artifacts.list('owner-b'), []);
  artifacts.clear();
  assert.deepEqual(artifacts.list('owner-a'), []);
});

test('artifact stores keep the newest entries within their byte and entry budgets', () => {
  let sequence = 0;
  const artifacts = createArtifacts({
    newId: () => `artifact-${++sequence}`,
    maxBytes: 6,
    maxEntries: 3,
  });
  const first = artifacts.add('owner', { name: 'first', chunks: [new Uint8Array(2)] });
  const pending = artifacts.add('owner', { name: 'pending', state: 'pending' });
  const second = artifacts.add('owner', { name: 'second', data: 'AQID' });
  const third = artifacts.add('owner', { name: 'third', data: 'AQID', bytes: 3 });
  assert.equal(artifacts.get('owner', first.id), undefined, 'the oldest finished artifact makes room');
  assert.ok(artifacts.get('owner', pending.id), 'a pending artifact holds no bytes yet');
  assert.ok(artifacts.get('owner', second.id));
  assert.ok(artifacts.get('owner', third.id));
  artifacts.update(pending.id, { state: 'complete', chunks: [new Uint8Array(4)] });
  assert.ok(artifacts.get('owner', pending.id), 'the entry that just completed is kept');
  assert.equal(artifacts.get('owner', second.id), undefined);
  assert.equal(artifacts.get('owner', third.id), undefined);
  const other = artifacts.add('other', { name: 'other', data: 'AQID' });
  assert.ok(artifacts.get('other', other.id), 'the budget applies to each session');
  const counted = createArtifacts({ newId: () => `counted-${++sequence}`, maxBytes: 100, maxEntries: 2 });
  const oldest = counted.add('owner', { name: 'oldest', data: 'AQID' });
  const middle = counted.add('owner', { name: 'middle', data: 'AQID' });
  const newest = counted.add('owner', { name: 'newest', data: 'AQID' });
  assert.equal(counted.get('owner', oldest.id), undefined, 'the entry-count budget also drops the oldest');
  assert.ok(counted.get('owner', middle.id));
  assert.ok(counted.get('owner', newest.id));
});

test('artifact content reads from byte chunks or base64 attachments', () => {
  assert.deepEqual(artifactBytes({ chunks: [new Uint8Array([1]), new Uint8Array([2, 3])] }), new Uint8Array([1, 2, 3]));
  assert.deepEqual(artifactBytes({ data: 'AQID' }), new Uint8Array([1, 2, 3]));
  assert.equal(artifactText({ chunks: [new TextEncoder().encode('report')] }), 'report');
  const attached = { name: 'a.txt', mimeType: 'text/plain', data: 'AQI=' };
  assert.deepEqual(artifactFile(attached), attached, 'attachment data is reused as it is');
  assert.deepEqual(
    artifactFile({ name: 'a.txt', mimeType: 'text/plain', chunks: [new Uint8Array([1, 2])] }),
    { name: 'a.txt', mimeType: 'text/plain', data: 'AQI=' },
    'download chunks are encoded for an upload',
  );
});

test('artifact states report precise availability errors', () => {
  const id = 'artifact-id';
  assert.throws(() => requireUsableArtifact(undefined, id), {
    message: `Artifact ${id} is not available in this session.`,
  });
  for (const [state, message] of [
    ['pending', `Artifact ${id} is still being saved.`],
    ['interrupted', `Artifact ${id} was cancelled or interrupted and has no content.`],
    ['unknown', `Artifact ${id} may not have completed. Check the page or downloads before retrying.`],
    ['failed', `Artifact ${id} could not be saved.`],
  ]) {
    assert.throws(() => requireUsableArtifact({ state }, id), { message }, state);
  }
  const complete = { state: 'complete' };
  assert.equal(requireUsableArtifact(complete, id), complete);
});

test('extraction results export their fields as CSV or Markdown', () => {
  const results = JSON.stringify({ fields: { topic: 'Title', heading: ['One', 'Two'] }, omitted: ['links'] });
  assert.equal(formatResults(results, 'csv'), 'field,value\ntopic,Title\nheading,"[""One"",""Two""]"');
  assert.equal(
    formatResults(results, 'markdown'),
    '| field | value |\n| --- | --- |\n| topic | Title |\n| heading | ["One","Two"] |',
  );
  assert.throws(() => formatResults(JSON.stringify({ fields: {} }), 'csv'), /does not contain table rows/);
  assert.throws(() => formatResults('null', 'markdown'), /does not contain table rows/);
});

test('an extraction of one list exports that list as the table', () => {
  const orders = [
    { title: 'Desk', total: 1234.5 },
    { title: 'Lamp', total: null },
  ];
  const table = (fields) => formatResults(JSON.stringify({ fields }), 'csv');
  assert.equal(table({ orders }), 'title,total\nDesk,1234.5\nLamp,');
  assert.equal(table({ orders: [] }), 'field,value\norders,[]');
  assert.equal(table({ rows: [['Desk']] }), 'field,value\nrows,"[[""Desk""]]"');
});

test('table-like JSON results export as CSV or Markdown', () => {
  const records = JSON.stringify([{ name: 'alpha', note: 'a,b' }, { name: 'beta' }]);
  assert.equal(formatResults('plain text', 'text'), 'plain text');
  assert.equal(formatResults(records, 'csv'), 'name,note\nalpha,"a,b"\nbeta,');
  assert.equal(formatResults(records, 'markdown'), '| name | note |\n| --- | --- |\n| alpha | a,b |\n| beta |  |');
  const rows = JSON.stringify([
    ['a', 1],
    ['b', null],
  ]);
  assert.equal(formatResults(rows, 'csv'), 'a,1\nb,');
  assert.equal(
    formatResults(JSON.stringify([{ value: { ok: true }, text: 'x|y\nz\rC:\\|' }]), 'markdown'),
    '| value | text |\n| --- | --- |\n| {"ok":true} | x\\|y z C:\\\\\\| |',
    'objects are serialized and Markdown cells are escaped',
  );
  for (const invalid of ['not json', '{}', '[]', '[1,2]', '[null]']) {
    assert.throws(() => formatResults(invalid, 'csv'), /does not contain table rows to write as CSV/, invalid);
  }
  assert.throws(() => formatResults('[]', 'markdown'), /to write as Markdown/);
});

test('a completed save records an artifact from start to final receipt', async (t) => {
  const env = fixture(t);
  const events = [];
  const artifact = {
    started: (details) => {
      events.push(['started', details]);
      return 'artifact-1';
    },
    completed: (...details) => events.push(['completed', ...details]),
    failed: (...details) => events.push(['failed', ...details]),
  };
  const receipt = await env.exports.save(
    { origin, artifact },
    { chunks: [bytes], bytes: 2 },
    { filename: 'fixture', mimeType: 'application/octet-stream', contentType: 'text/plain' },
  );
  assert.deepEqual(receipt, {
    downloadId: 42,
    path: '/fixture/fixture',
    filename: 'fixture',
    bytes: 2,
    fileId: 'artifact-1',
    mimeType: 'text/plain',
    complete: true,
  });
  assert.deepEqual(events, [
    ['started', { filename: 'fixture', mimeType: 'text/plain', downloadId: 42 }],
    [
      'completed',
      'artifact-1',
      {
        downloadId: 42,
        path: '/fixture/fixture',
        filename: 'fixture',
        bytes: 2,
        chunks: [bytes],
        mimeType: 'text/plain',
        complete: true,
      },
    ],
  ]);
});

test('startOnly records its artifact even after the prepared URL expires', async (t) => {
  for (const state of ['complete', 'interrupted']) {
    const env = fixture(t, { state: 'in_progress' });
    const events = [];
    const artifact = {
      started: () => 'artifact-1',
      completed: (id, file) => events.push(['completed', id, file]),
      failed: (id, error) => events.push(['failed', id, error.message]),
    };
    assert.deepEqual(
      await env.exports.save(
        { origin, startOnly: true, artifact },
        { chunks: [bytes], bytes: 2 },
        { filename: 'fixture', mimeType: 'text/plain' },
      ),
      {
        downloadId: 42,
        started: true,
        fileId: 'artifact-1',
        filename: 'fixture',
        bytes: 2,
        mimeType: 'text/plain',
        complete: false,
      },
    );
    const [retention] = env.timers.values();
    assert.equal(retention.delay, 3_600_000);
    retention.callback();
    assert.equal(env.revoke.mock.callCount(), 1, 'revoke the URL on time');
    assert.equal(events.length, 0, 'the artifact is still pending');
    env.changeState(42, state);
    await setImmediate();
    assert.equal(env.revoke.mock.callCount(), 1, 'completion does not revoke the URL twice');
    if (state === 'complete') {
      assert.deepEqual(events, [
        [
          'completed',
          'artifact-1',
          {
            downloadId: 42,
            path: '/fixture/fixture',
            filename: 'fixture',
            bytes: 2,
            chunks: [bytes],
            mimeType: 'text/plain',
            complete: true,
          },
        ],
      ]);
    } else {
      assert.deepEqual(events, [['failed', 'artifact-1', 'Download 42 was interrupted.']]);
    }
  }
});

test('a slow or aborted save reports its artifact instead of claiming success', async (t) => {
  const timeoutEnv = fixture(t, { state: 'in_progress' });
  const timeoutEvents = [];
  const timeoutArtifact = {
    started: () => 'artifact-1',
    completed: () => timeoutEvents.push('completed'),
    failed: (id, error) => timeoutEvents.push([id, error.failure?.code]),
  };
  const waiting = timeoutEnv.exports.save(
    { origin, artifact: timeoutArtifact },
    { chunks: [bytes], bytes: 2 },
    { filename: 'fixture', mimeType: 'text/plain' },
  );
  await setImmediate();
  const deadline = [...timeoutEnv.timers.values()].find((timer) => timer.delay === 10_000);
  deadline.callback();
  assert.equal((await waiting).pending, true);
  assert.deepEqual(timeoutEvents, []);
  timeoutEnv.changeState(42, 'complete');
  await setImmediate();
  assert.deepEqual(timeoutEvents, ['completed'], 'a download that finishes after the wait completes its artifact');

  const abortEnv = fixture(t, { state: 'in_progress' });
  const abortEvents = [];
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(
    abortEnv.exports.save(
      {
        origin,
        signal: abort.signal,
        artifact: {
          started: () => 'artifact-2',
          completed: () => abortEvents.push('completed'),
          failed: (id, error) => abortEvents.push([id, error.name]),
        },
      },
      { chunks: [bytes], bytes: 2 },
      { filename: 'fixture', mimeType: 'text/plain' },
    ),
    { name: 'AbortError' },
  );
  assert.deepEqual(abortEvents, [['artifact-2', 'AbortError']]);
});

test('a save that never starts a download leaves no artifact behind', async (t) => {
  const env = fixture(t);
  const events = [];
  env.downloads.save.mock.mockImplementationOnce(async () => {
    throw new Error('save failed');
  });
  await assert.rejects(
    env.exports.save(
      {
        origin,
        artifact: {
          started: () => events.push('started'),
          completed: () => events.push('completed'),
          failed: () => events.push('failed'),
        },
      },
      { chunks: [bytes], bytes: 2 },
      { filename: 'fixture', mimeType: 'text/plain' },
    ),
    /save failed/,
  );
  assert.deepEqual(events, [], 'nothing was recorded because no download started');
});

test('a generated download with no session artifact returns a null file ID in both modes', async (t) => {
  const env = fixture(t);
  const artifact = { started: () => undefined, completed() {}, failed() {} };
  const format = { filename: 'fixture', mimeType: 'text/plain' };
  const receipt = await env.exports.save({ origin, artifact }, { chunks: [bytes], bytes: 2 }, format);
  assert.equal(receipt.fileId, null);
  const late = fixture(t, { state: 'in_progress' });
  const started = await late.exports.save({ origin, startOnly: true, artifact }, { chunks: [bytes], bytes: 2 }, format);
  assert.deepEqual(started, {
    downloadId: 42,
    started: true,
    fileId: null,
    filename: 'fixture',
    bytes: 2,
    mimeType: 'text/plain',
    complete: false,
  });
  late.changeState(42, 'complete');
});

test('download receipts and artifacts keep the declared type while the browser saves a generic blob', async (t) => {
  const url = origin + '/report';
  for (const [type, expected] of [
    ['image/png; charset=binary', 'image/png'],
    [null, 'application/octet-stream'],
    ['; charset=binary', 'application/octet-stream'],
  ]) {
    const env = fixture(t, { response: reply(url, { type }) });
    const types = [];
    const artifact = {
      started: ({ mimeType }) => {
        types.push(mimeType);
        return 'artifact-1';
      },
      completed: (_id, { mimeType }) => types.push(mimeType),
    };
    const receipt = await env.exports.download({ origin, url, artifact });
    assert.equal(receipt.mimeType, expected);
    assert.equal(receipt.complete, true);
    assert.deepEqual(types, [expected, expected]);
    assert.equal(env.prepareUrl.mock.calls[0].arguments[2], 'application/octet-stream');
  }
});

test('two waits for the same download finish together and both prepared URLs are revoked', async (t) => {
  const env = fixture(t, { state: 'in_progress' });
  const save = () =>
    env.exports.save({ origin }, { chunks: [bytes], bytes: 2 }, { filename: 'fixture', mimeType: 'text/plain' });
  const first = save();
  const second = save();
  const completed = Promise.all([first, second]);
  await setImmediate();
  env.changeState(42, 'complete');
  assert.equal(env.revoke.mock.callCount(), 2);
  const receipts = await Promise.race([completed, setImmediate('still waiting')]);
  assert.deepEqual(
    receipts.map(({ downloadId }) => downloadId),
    [42, 42],
  );
  assert.equal(env.timers.size, 0);
});

test('session-only generated files check the session before creating and saving the blob', async (t) => {
  const env = fixture(t);
  let current = true;
  const check = t.mock.fn(async () => {
    if (!current) throw new Error('The artifact session ended.');
  });
  const file = { chunks: [bytes], bytes: bytes.length };
  const format = { filename: 'difference.png', mimeType: 'image/png' };
  const scope = { check, sessionOnly: true };
  assert.equal((await env.exports.save(scope, file, format)).filename, 'difference.png');
  assert.equal(check.mock.callCount(), 2);
  assert.equal(env.verify.mock.callCount(), 0);
  const cancel = AbortSignal.abort(new Error('Session save cancelled.'));
  await assert.rejects(env.exports.save({ ...scope, signal: cancel }, file, format), /cancelled/u);
  assert.equal(env.prepareUrl.mock.callCount(), 1);
  env.prepareUrl.mock.mockImplementationOnce(async () => {
    current = false;
    return { url: 'blob:fixture', revoke: env.revoke };
  });
  await assert.rejects(env.exports.save(scope, file, format), /artifact session ended/u);
  assert.equal(env.downloads.save.mock.callCount(), 1);
  assert.equal(env.revoke.mock.callCount(), 2);
});

test('a private tab fetches and saves its own download without the normal profile', async (t) => {
  const url = origin + '/file';
  const start = t.mock.fn(async () => ({ downloadId: 42, revoke: async () => {} }));
  const request = t.mock.fn(async () => reply(url));
  const env = fixture(t);
  const downloads = {
    ...env.downloads,
    readState: (_id, listen) => listen('complete'),
    onStateChanged: () => {},
    readCompletedFile: async () => ({ path: '/fixture/ainsep-file', filename: 'ainsep-file', bytes: 2 }),
  };
  const exports = createFileExports(
    {
      downloads,
      verify: env.verify,
      prepareUrl: env.prepareUrl,
      findPrivateTab: async () => ({ fetch: request, start }),
    },
    { fetcher: env.fetcher },
  );
  const receipt = await exports.download({ origin, url, tabId: 7 });
  assert.equal(receipt.downloadId, 42);
  assert.equal(receipt.signIns, undefined);
  assert.equal(env.fetcher.mock.callCount() + env.downloads.save.mock.callCount(), 0);
  assert.equal(env.prepareUrl.mock.callCount(), 0);
  request.mock.mockImplementation(async () => Object.assign(reply(url), { anonymous: true }));
  const { signal } = new AbortController();
  assert.equal((await exports.download({ origin, url, tabId: 7, signal })).signIns, 'none');
});
