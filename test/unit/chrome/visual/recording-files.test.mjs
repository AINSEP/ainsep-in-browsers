import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { createRecordingFiles } from '../../../../src/chrome/visual/recording-files.js';

const id = 'recording';
const url = 'blob:chrome-extension://fixture/file';
const path = '/tmp/clip.webm';
const bytes = 20;

function fixture(t) {
  const listeners = new Set();
  const sendMessage = t.mock.fn(async () => ({}));
  const downloads = {
    download: t.mock.fn(async () => 12),
    search: t.mock.fn(async () => [{ state: 'complete', filename: path }]),
    onChanged: { addListener: (listen) => listeners.add(listen), removeListener: (listen) => listeners.delete(listen) },
  };
  const ensureDocument = t.mock.fn(async () => {});
  const files = createRecordingFiles(
    { runtime: { sendMessage, getURL: () => 'chrome-extension://fixture/' }, downloads },
    ensureDocument,
  );
  return { files, sendMessage, downloads, listeners, ensureDocument };
}

test('recording messages use the existing offscreen document and default to WebM', async (t) => {
  const { files, sendMessage, ensureDocument } = fixture(t);
  await files.start(id, {});
  await files.start(id, { format: 'gif' });
  await files.add(id, { data: 'frame' });
  await files.finish(id);
  await files.discard(id);
  assert.equal(ensureDocument.mock.callCount(), 2);
  assert.deepEqual(
    sendMessage.mock.calls.map(({ arguments: [message] }) => [message.operation, message.input?.format]),
    [
      ['start', 'webm'],
      ['start', 'gif'],
      ['add', undefined],
      ['finish', undefined],
      ['discard', undefined],
    ],
  );
  sendMessage.mock.mockImplementationOnce(async () => undefined);
  await assert.rejects(files.finish(id), /reach the clip encoder/);
  sendMessage.mock.mockImplementationOnce(async () => ({ error: 'encoder failure' }));
  await assert.rejects(files.finish(id), /encoder failure/);
});

test('clip export waits for the actual pathname from the same download', async (t) => {
  const { files, downloads, listeners } = fixture(t);
  const mimeType = 'image/gif';
  const abort = new AbortController();
  downloads.search.mock.mockImplementationOnce(async () => [{ state: 'in_progress' }]);
  const pending = files.export(id, { url, bytes, mimeType }, abort.signal);
  await setImmediate();
  const [changed] = listeners;
  changed({ id: 11, state: 'complete' });
  changed({ id: 12 });
  assert.equal(downloads.search.mock.callCount(), 1);
  changed({ id: 12, state: 'complete' });
  assert.deepEqual(await pending, { path, bytes, mimeType });
  assert.equal(listeners.size, 0);
  assert.equal(downloads.download.mock.calls[0].arguments[0].filename, 'ainsep-recording-recording.gif');
  await files.export(id, { url, bytes, mimeType: 'video/webm' });
  assert.equal(downloads.download.mock.calls[1].arguments[0].filename, 'ainsep-recording-recording.webm');
});

test('clip export rejects foreign blobs, failed downloads, and cancellations', async (t) => {
  const { files, downloads, listeners } = fixture(t);
  const input = { url, bytes, mimeType: 'video/webm' };
  await assert.rejects(files.export(id, { ...input, url: 'blob:https://site.test/foreign' }), /prepare the recording/);
  await assert.rejects(files.export(id, { ...input, url: undefined }), /prepare the recording/);
  for (const state of ['interrupted', 'complete', undefined]) {
    downloads.search.mock.mockImplementationOnce(async () => (state ? [{ state }] : []));
    await assert.rejects(files.export(id, input), /did not finish/);
  }
  downloads.search.mock.mockImplementationOnce(async () => {
    throw new Error('search failed');
  });
  await assert.rejects(files.export(id, input), /search failed/);
  await assert.rejects(files.export(id, input, AbortSignal.abort(new Error('early abort'))), /early abort/);
  const abort = new AbortController();
  downloads.search.mock.mockImplementationOnce(async () => [{ state: 'in_progress' }]);
  const pending = assert.rejects(files.export(id, input, abort.signal), /late abort/);
  await setImmediate();
  abort.abort(new Error('late abort'));
  await pending;
  assert.equal(listeners.size, 0);
});
