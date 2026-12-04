import assert from 'node:assert/strict';
import test from 'node:test';
import { createClipEncoder } from '../../../../src/chrome/offscreen/clip-encoder.js';
import { createOffscreenDocument } from '../../../../src/chrome/offscreen/document.js';

const frame = { data: btoa('jpeg'), mimeType: 'image/jpeg' };
const id = 'recording';

function setup(t) {
  const blobs = new Map();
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
        blobs.set('blob:fixture', blob);
        return 'blob:fixture';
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
  const { url, bytes, mimeType } = await command('finish');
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
  assert.equal(file.mimeType, 'video/webm');
  assert.equal(await blobs.get(file.url).text(), 'webm');
  assert.equal(stop.mock.callCount(), 1);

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
