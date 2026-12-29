import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDownloadPort } from '../../../src/webext/downloads.js';

test('downloads forward the save policy and normalize change and search results', async (t) => {
  const api = {
    download: t.mock.fn(async () => 7),
    onChanged: { addListener: t.mock.fn() },
    search: t.mock.fn(async ({ id }) => {
      if (id === 7) return [{ state: 'complete' }];
      if (id === 9) throw new Error('History is unavailable');
      return [];
    }),
  };
  const port = createDownloadPort(api);
  const url = 'blob:extension://fixture/file';
  assert.equal(await port.save(url, 'fixture.pdf'), 7, 'save returns the download ID');
  assert.deepEqual(
    api.download.mock.calls[0].arguments,
    [{ url, filename: 'fixture.pdf', conflictAction: 'uniquify', saveAs: false }],
    'save uses the local download policy',
  );

  const changes = t.mock.fn();
  port.onStateChanged(changes);
  const [onChanged] = api.onChanged.addListener.mock.calls[0].arguments;
  onChanged({ id: 7, state: { previous: 'in_progress', current: 'complete' } });
  onChanged({ id: 8, bytesReceived: { current: 2 } });
  assert.deepEqual(
    changes.mock.calls.map((call) => call.arguments),
    [
      [7, 'complete'],
      [8, undefined],
    ],
    'only the current state and download ID are forwarded',
  );

  const read = t.mock.fn();
  for (const id of [7, 8, 9]) port.readState(id, read);
  createDownloadPort({}).readState(10, read);
  createDownloadPort(undefined).onStateChanged(changes);
  await setImmediate();
  assert.deepEqual(
    api.search.mock.calls.map((call) => call.arguments),
    [[{ id: 7 }], [{ id: 8 }], [{ id: 9 }]],
    'searches use only the download ID',
  );
  assert.deepEqual(
    read.mock.calls.map((call) => call.arguments),
    [['complete'], [undefined]],
    'search reports a matching or missing entry and absorbs an unavailable history',
  );
});

test('completed file data uses the final vendor path and size, never a provisional item', async () => {
  const completed = { state: 'complete', filename: 'C:\\Downloads\\fixture (1).txt', fileSize: 17, mime: 'text/plain' };
  let item = completed;
  const port = createDownloadPort({ search: async () => (item ? [item] : []) });
  assert.deepEqual(await port.readCompletedFile(7), {
    path: completed.filename,
    filename: 'fixture (1).txt',
    bytes: 17,
    mimeType: 'text/plain',
    complete: true,
  });
  assert.deepEqual(await port.readDownload(7), {
    state: 'complete',
    path: completed.filename,
    filename: 'fixture (1).txt',
    bytes: 17,
    mimeType: 'text/plain',
    complete: true,
  });
  item = { ...completed, state: 'in_progress', fileSize: -1, totalBytes: 17 };
  assert.deepEqual(await port.readDownload(7), {
    state: 'in_progress',
    filename: 'fixture (1).txt',
    bytes: 17,
    mimeType: 'text/plain',
    complete: false,
  });
  item = undefined;
  assert.deepEqual(await port.readDownload(7), { state: undefined });
  for (const value of [
    undefined,
    { ...completed, state: 'in_progress' },
    { ...completed, filename: '' },
    { ...completed, fileSize: undefined },
    { ...completed, fileSize: -1 },
  ]) {
    item = value;
    await assert.rejects(port.readCompletedFile(7), /final path and size for download 7/);
  }
});

test('completed download sizes accept the exact safe integer boundaries', async () => {
  const filename = '/downloads/fixture.pdf';
  for (const [size, accepted] of [
    [-1, false],
    [0, true],
    [1, true],
    [1.5, false],
    [Number.MAX_SAFE_INTEGER, true],
    [Number.MAX_SAFE_INTEGER + 1, false],
    [Infinity, false],
    ['1', false],
  ]) {
    const port = createDownloadPort({ search: async () => [{ state: 'complete', filename, fileSize: size }] });
    if (accepted) {
      assert.deepEqual(await port.readCompletedFile(7), {
        path: filename,
        filename: 'fixture.pdf',
        bytes: size,
        mimeType: 'application/octet-stream',
        complete: true,
      });
    } else
      await assert.rejects(port.readCompletedFile(7), {
        message: 'Could not read the final path and size for download 7.',
      });
  }
});

test('created downloads are normalized for the core and can be unobserved', (t) => {
  let created;
  const removeListener = t.mock.fn();
  const api = {
    onCreated: {
      addListener: (listener) => {
        created = listener;
      },
      removeListener,
    },
  };
  const seen = [];
  const stop = createDownloadPort(api).onCreated((item) => seen.push(item));
  const item = {
    id: 7,
    url: 'https://fixture.test/report',
    finalUrl: 'https://fixture.test/report.csv',
    referrer: 'https://fixture.test/page',
    byExtensionId: 'extension',
    filename: '/downloads/report.csv',
    state: 'in_progress',
  };
  created(item);
  const expected = {
    id: 7,
    url: item.url,
    finalUrl: item.finalUrl,
    referrer: item.referrer,
    byExtensionId: 'extension',
    filename: 'report.csv',
    state: 'in_progress',
    mimeType: 'application/octet-stream',
    complete: false,
  };
  assert.deepEqual(seen, [expected], 'forward the attribution fields and public download status');
  stop();
  assert.deepEqual(removeListener.mock.calls[0].arguments, [created], 'remove the exact listener');
  for (const downloads of [undefined, {}, { onCreated: { addListener() {} } }]) {
    assert.doesNotThrow(
      createDownloadPort(downloads).onCreated(() => {}),
      'a browser without the event or its removal yields a no-op unsubscribe',
    );
  }
});

test('started downloads query the same time filter in both browsers and normalize display names', async () => {
  const startedAt = Date.parse('2026-01-02T12:00:00.000Z');
  const file = {
    id: 6,
    url: 'https://fixture.test/report',
    startTime: '2026-01-02T12:00:01.000Z',
    filename: 'C:\\Downloads\\report.txt',
    state: 'in_progress',
  };
  const port = createDownloadPort({
    async search(query) {
      assert.deepEqual(query, { startedAfter: '2026-01-02T12:00:00.000Z' });
      return [file];
    },
  });
  const [started] = await port.findStartedDownloads({ startedAt });
  assert.deepEqual(
    [started.id, started.filename, started.startedAt, started.state],
    [6, 'report.txt', Date.parse(file.startTime), 'in_progress'],
  );
});
