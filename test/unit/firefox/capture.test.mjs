import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirefoxCapture } from '../../../src/firefox/capture.js';

const scope = { tabId: 3, origin: 'https://fixture.test', documentId: 'fixture-document' };
const geometry = { x: 5, y: 45, width: 100, height: 80, rects: [[12, 27, 1, 2]] };
const pixels = 'synthetic png';

function fixture({ onMask = () => geometry, onCapture = () => {} } = {}) {
  const listeners = new Set();
  const masks = [];
  const captures = [];
  const api = {
    scripting: {
      executeScript: async ({ target, args: [operation] }) => {
        assert.deepEqual(target, { tabId: scope.tabId, documentIds: [scope.documentId] });
        masks.push(operation);
        return [{ documentId: scope.documentId, result: onMask(operation) }];
      },
    },
    tabs: {
      captureTab: async (tabId, options) => {
        captures.push({ tabId, options });
        onCapture((details) => listeners.forEach((listener) => listener(details)));
        return `data:image/png;base64,${btoa(pixels)}`;
      },
    },
    webNavigation: {
      onCommitted: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
    },
  };
  return { capture: createFirefoxCapture(api), masks, captures, listeners };
}

function fakeGraphics(t, { width = 200, height = 160 } = {}) {
  const decoded = [];
  const bitmap = { width, height, close: () => decoded.push('close') };
  class Canvas {
    constructor(width, height) {
      Object.assign(this, { width, height });
    }
    getContext() {
      return { drawImage: () => {}, fillRect: () => {} };
    }
    async convertToBlob({ type }) {
      return new Blob(['masked jpeg'], { type });
    }
  }
  const originals = ['OffscreenCanvas', 'createImageBitmap'].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(globalThis, name),
  ]);
  Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: Canvas });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    value: async (blob) => {
      decoded.push({ type: blob.type, text: await blob.text() });
      return bitmap;
    },
  });
  t.after(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return { decoded, bitmap };
}

test('a viewport screenshot renders the visible rectangle at device resolution and is pointer-ready', async (t) => {
  const { decoded } = fakeGraphics(t);
  const ready = { ...geometry, picture: { ready: true } };
  const { capture, masks, captures, listeners } = fixture({ onMask: () => ready });
  const image = await capture.screenshot({ ...scope, pictureId: 'picture-1' });
  assert.deepEqual(captures, [
    { tabId: scope.tabId, options: { format: 'png', rect: { x: 5, y: 45, width: 100, height: 80 } } },
  ]);
  assert.deepEqual(
    masks.map(({ kind, pictureId, phase }) => [kind, pictureId, phase]),
    [
      ['mask', 'picture-1', undefined],
      ['mask', 'picture-1', undefined],
    ],
  );
  assert.deepEqual(decoded, [{ type: 'image/png', text: pixels }, 'close']);
  assert.deepEqual(image, {
    mimeType: 'image/jpeg',
    data: btoa('masked jpeg'),
    width: 200,
    height: 160,
    regionsMasked: 1,
    viewport: { width: 100, height: 80 },
    pointerReady: true,
  });
  assert.equal(listeners.size, 0);
});

test('a region capture clamps to the viewport and an open capture session can be reused', async (t) => {
  fakeGraphics(t);
  const { capture, captures } = fixture();
  const session = await capture.open({ ...scope, imageBytes: 64_000, region: { x: 90, y: 60, width: 40, height: 40 } });
  const image = await session.frame();
  await session.close();
  assert.deepEqual(image.region, { x: 90, y: 60, width: 10, height: 20 });
  assert.equal(image.pointerReady, undefined, 'a page without a recorded picture is not pointer-ready');
  assert.deepEqual(captures[0].options.rect, { x: 5, y: 45, width: 100, height: 80 });
  await assert.rejects(capture.open({ ...scope, region: { x: -1, y: 0, width: 1, height: 1 } }), /screenshot region/);
  const stopped = new AbortController();
  stopped.abort(new Error('Stopped.'));
  await assert.rejects(capture.open({ ...scope, signal: stopped.signal }), /Stopped/);
});

test('a full page renders the whole document at a scale that fits the image limit', async (t) => {
  fakeGraphics(t, { width: 4000, height: 2000 });
  const warning = 'Masks cover a column.';
  const page = { ...geometry, x: 0, y: 0, documentSize: { width: 2000, height: 1000 }, pixelRatio: 2, warning };
  const onMask = ({ fullPage }) => (fullPage.phase === 'position' ? { x: 0, y: 0 } : page);
  const { capture, masks, captures } = fixture({ onMask });
  const image = await capture.screenshot({ ...scope, fullPage: true });
  assert.deepEqual(captures[0].options, {
    format: 'png',
    rect: { x: 0, y: 0, width: 2000, height: 1000 },
    scale: 2,
  });
  assert.deepEqual(
    masks.map(({ fullPage }) => fullPage.phase),
    ['position', 'start', 'finish', 'cancel', 'position'],
  );
  assert.deepEqual(image.documentSize, { width: 2000, height: 1000 });
  assert.deepEqual(image.scroll, { x: 0, y: 0 });
  assert.equal(image.warning, warning);
});

test('a capture fails when the shared document is replaced or the page shifts meanwhile', async (t) => {
  const { decoded } = fakeGraphics(t);
  const replaced = fixture({
    onCapture: (commit) => commit({ tabId: scope.tabId, frameId: 0, documentId: 'other-document' }),
  });
  await assert.rejects(replaced.capture.screenshot(scope), /shared page changed during capture/);
  assert.equal(replaced.listeners.size, 0);

  let phase = 0;
  const shifting = fixture({ onMask: () => ({ ...geometry, y: geometry.y + phase++ }) });
  await assert.rejects(shifting.capture.screenshot(scope), /page shifted during capture/);
  assert.deepEqual(decoded, [{ type: 'image/png', text: pixels }, 'close'], 'release the pixels of a rejected capture');
});

test('Firefox re-encodes lossless source pixels at one output pixel per CSS pixel', async (t) => {
  fakeGraphics(t);
  const { capture, captures } = fixture({ onMask: () => ({ ...geometry, pixelRatio: 2 }) });
  const result = await capture.screenshot({ ...scope, settings: { format: 'webp', scale: 'css', retain: true } });
  assert.deepEqual([result.mimeType, result.width, result.height, result.pixelRatio], ['image/webp', 100, 80, 2]);
  assert.equal(captures[0].options.format, 'png');
  assert.equal(result.retained.bytes.byteLength, 'masked jpeg'.length);
});
