import assert from 'node:assert/strict';
import test from 'node:test';
import { createClipEncoder } from '../../../../src/chrome/offscreen/clip-encoder.js';
import { createOffscreenDocument } from '../../../../src/chrome/offscreen/document.js';

const frame = { data: btoa('jpeg'), mimeType: 'image/jpeg' };
const id = 'recording';

function setup(t) {
  const blobs = new Map();
  let nextUrl = 0;
  const view = { width: 320, height: 160, close: t.mock.fn() };
  const fillText = t.mock.fn();
  const context = {
    fillRect() {},
    drawImage() {},
    save() {},
    beginPath() {},
    rect() {},
    clip() {},
    restore() {},
    arc() {},
    fill() {},
    stroke() {},
    fillText,
    measureText: () => ({ width: 10 }),
    getImageData: (...[, , width, height]) => ({ data: new Uint8Array(width * height * 4) }),
  };
  const sample = t.mock.fn();
  const stop = t.mock.fn();
  const track = { requestFrame: sample, stop };
  const canvas = { getContext: () => context, captureStream: () => ({ getVideoTracks: () => [track] }) };
  let recorder;
  class MediaRecorder {
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: new Blob(['webm']) });
      this.onstop();
    }
    constructor() {
      recorder = this;
    }
  }
  const encode = createClipEncoder({
    document: { createElement: () => canvas },
    createImageBitmap: async () => view,
    MediaRecorder,
    now: () => 20,
    url: {
      createObjectURL(blob) {
        const url = `blob:fixture-${++nextUrl}`;
        blobs.set(url, blob);
        return url;
      },
      revokeObjectURL: (url) => blobs.delete(url),
    },
  });
  return {
    command: (operation, fields) => encode({ operation, id, ...fields }),
    blobs,
    view,
    sample,
    stop,
    fillText,
    recorder: () => recorder,
  };
}

test('the offscreen encoder writes GIF dimensions, markers, and captions', async (t) => {
  const { command, blobs, view, fillText } = setup(t);
  await command('start', { input: { format: 'gif', caption: ' Caption ', pointer: true, clicks: true } });
  const click = { x: 0.5, y: 0.5, ageMs: 0 };
  await command('add', { frame: { ...frame, pointer: { position: click, click } } });
  assert.equal(view.close.mock.callCount(), 1);
  assert.ok(fillText.mock.calls.some(({ arguments: [text] }) => text === 'Caption'));
  assert.ok(fillText.mock.calls.some(({ arguments: [text] }) => text === '00:00.0'));
  const { bytes, mimeType } = await command('finish');
  assert.equal(blobs.size, 0, 'finishing does not retain a blob URL');
  const { url } = await command('prepare');
  assert.equal(mimeType, 'image/gif');
  const gif = Buffer.from(await blobs.get(url).arrayBuffer());
  assert.equal(gif.length, bytes);
  assert.equal(gif.readUInt16LE(6), 260);
  assert.equal(gif.readUInt16LE(8), 130);
  await command('discard');
  assert.equal(blobs.size, 0);
  await command('discard');
  await assert.rejects(command('add', { frame }), /encoder was closed/);
});

test('the offscreen WebM encoder closes tracks and propagates encoder errors', async (t) => {
  const { command, blobs, sample, stop, recorder } = setup(t);
  await command('start', { input: { format: 'webm' } });
  await command('add', { frame });
  await command('add', { frame });
  assert.equal(sample.mock.callCount(), 2);
  const file = await command('finish');
  await assert.rejects(command('add', { frame }), /encoder was closed/);
  assert.deepEqual(await command('finish'), file, 'a repeated finish keeps the same export receipt');
  assert.equal(file.mimeType, 'video/webm');
  assert.deepEqual(file, { mimeType: 'video/webm', bytes: 4 });
  const first = await command('prepare');
  const second = await command('prepare');
  assert.notEqual(first.url, second.url, 'parallel exports own different URLs');
  assert.equal(await blobs.get(first.url).text(), 'webm');
  await command('revoke', first);
  assert.equal(blobs.has(first.url), false, 'the completed export released its URL');
  assert.equal(await blobs.get(second.url).text(), 'webm', 'another export is unaffected');
  assert.equal(stop.mock.callCount(), 1);

  await command('discard');
  assert.equal(blobs.size, 0, 'discard revokes any remaining export URL');
  await command('start', { input: { format: 'webm', clicks: true, pointer: true } });
  await command('add', { frame });
  const recorderState = recorder();
  recorderState.ondataavailable({ data: { size: 12 * 1024 * 1024 } });
  await assert.rejects(command('add', { frame }), /size limit/);
  recorderState.state = 'inactive';
  recorderState.onerror();
  await assert.rejects(command('discard'), /WebM encoder stopped/);
  assert.equal(stop.mock.callCount(), 2);
});

test('only the original session key can recover an interrupted offscreen recording', async (t) => {
  const { command, stop } = setup(t);
  const sessionKey = 'fixture-session';
  await assert.rejects(command('recover', { input: { sessionKey } }), /belongs to this session/);
  await command('start', { input: { format: 'webm', sessionKey } });
  await command('add', { frame });
  await assert.rejects(command('recover'), /belongs to this session/);
  await assert.rejects(command('recover', { input: { sessionKey: 'different' } }), /belongs to this session/);
  const file = { mimeType: 'video/webm', bytes: 4 };
  assert.deepEqual(await command('recover', { input: { sessionKey } }), file);
  assert.deepEqual(await command('recover', { input: { sessionKey } }), file);
  assert.equal(stop.mock.callCount(), 1);
});

test('offscreen document creation is shared and can retry', async (t) => {
  await assert.rejects(createOffscreenDocument({})(), /offscreen access/);
  const api = {
    runtime: { getURL: (path) => path, getContexts: t.mock.fn(async () => []) },
    offscreen: { createDocument: t.mock.fn(async () => {}) },
  };
  const ensure = createOffscreenDocument(api);
  await Promise.all([ensure(), ensure()]);
  assert.equal(api.offscreen.createDocument.mock.callCount(), 1);
  api.runtime.getContexts.mock.mockImplementationOnce(async () => [{ exists: true }]);
  await ensure();
  assert.equal(api.offscreen.createDocument.mock.callCount(), 1);
});

test('a rejected offscreen creation is shared and the next call retries', async (t) => {
  const failure = new Error('Chrome could not create the offscreen document.');
  const createDocument = t.mock.fn(async () => {});
  createDocument.mock.mockImplementationOnce(async () => {
    throw failure;
  });
  const getContexts = t.mock.fn(async () => []);
  const ensure = createOffscreenDocument({
    runtime: { getURL: (path) => path, getContexts },
    offscreen: { createDocument },
  });
  await Promise.all([
    assert.rejects(ensure(), (error) => error === failure),
    assert.rejects(ensure(), (error) => error === failure),
  ]);
  assert.equal(createDocument.mock.callCount(), 1);
  await ensure();
  assert.equal(createDocument.mock.callCount(), 2);
  assert.equal(getContexts.mock.callCount(), 2);
});

test('a pending clip export cannot open a URL after the clip is discarded', async (t) => {
  const { blobs, command, recorder } = setup(t);
  await command('start', { input: { format: 'webm' } });
  await assert.rejects(command('prepare'), /encoder was closed/);
  await command('add', { frame });
  const media = recorder();
  media.stop = () => {
    media.state = 'inactive';
  };
  const finished = command('finish');
  const exported = assert.rejects(command('prepare'), /encoder was closed/);
  await command('discard');
  media.ondataavailable({ data: new Blob(['webm']) });
  media.onstop();
  assert.deepEqual(await finished, { bytes: 4, mimeType: 'video/webm' });
  await exported;
  assert.equal(blobs.size, 0);
  assert.deepEqual(await command('revoke', { url: 'blob:not-owned' }), {});
});
