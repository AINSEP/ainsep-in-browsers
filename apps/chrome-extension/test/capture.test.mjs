import assert from 'node:assert/strict';
import test from 'node:test';
import { openTabCapture } from '../lib/capture.js';

const scope = { tabId: 3, origin: 'https://fixture.test', documentId: 'fixture-document' };
const geometry = {
  x: 5, y: 45, width: 100, height: 80,
  rects: [[12, 27, 1, 2], [91, 61, 3, 4]],
};

function fixture(onCapture = () => {}, onMask = () => geometry) {
  const listeners = new Set();
  const calls = [];
  const api = {
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target, method, params) => {
        calls.push({ method, params });
        onCapture((details) => listeners.forEach((listener) => listener(details)));
        return { data: btoa('synthetic screenshot') };
      },
    },
    scripting: { executeScript: async ({ target, args: [operation] }) => {
      assert.deepEqual(target, { tabId: scope.tabId, documentIds: [scope.documentId] });
      return [{ documentId: scope.documentId, result: onMask(operation) }];
    } },
    webNavigation: { onCommitted: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    } },
  };
  return { api, calls, listeners };
}

function fakeGraphics(t) {
  const operations = [];
  const bitmap = { width: 200, height: 160, close: () => operations.push({ type: 'close' }) };
  const originalCanvas = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
  const originalBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  class Canvas {
    constructor(width, height) { Object.assign(this, { width, height }); }
    getContext() {
      return {
        drawImage: (source, ...bounds) => operations.push({ type: 'draw', source, bounds, target: this }),
        fillRect: (...bounds) => operations.push({ type: 'mask', bounds, target: this }),
      };
    }
    async convertToBlob() {
      operations.push({ type: 'encode', target: this });
      return new Blob(['masked jpeg'], { type: 'image/jpeg' });
    }
  }
  Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: Canvas });
  Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async () => bitmap });
  t.after(() => {
    if (originalCanvas) Object.defineProperty(globalThis, 'OffscreenCanvas', originalCanvas);
    else delete globalThis.OffscreenCanvas;
    if (originalBitmap) Object.defineProperty(globalThis, 'createImageBitmap', originalBitmap);
    else delete globalThis.createImageBitmap;
  });
  return { operations, bitmap };
}

test('regional capture clamps CSS bounds and encodes only the already masked crop', async (t) => {
  const { operations, bitmap } = fakeGraphics(t);
  const { api, calls, listeners } = fixture();
  const session = await openTabCapture(api, { ...scope, region: { x: 90, y: 60, width: 40, height: 40 } });
  t.after(() => session.close());
  const image = await session.frame();

  assert.deepEqual(calls[0], { method: 'Page.captureScreenshot', params: {
    format: 'jpeg', quality: 68, fromSurface: true, captureBeyondViewport: false,
    clip: { x: 5, y: 45, width: 100, height: 80, scale: 1 },
  } });
  assert.deepEqual(image, {
    mimeType: 'image/jpeg', data: btoa('masked jpeg'), width: 20, height: 40, regionsMasked: 1,
    viewport: { width: 100, height: 80 },
    region: { x: 90, y: 60, width: 10, height: 20 },
  });
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'mask', 'draw', 'encode', 'close']);
  assert.equal(operations[0].source, bitmap);
  assert.equal(operations[3].source, operations[0].target);
  assert.deepEqual(operations[3].bounds, [180, 120, 20, 40, 0, 0, 20, 40]);
  assert.equal(operations[4].target, operations[3].target);
  assert.equal(listeners.size, 0);
});

test('an unqualified frame keeps its full viewport and masks', async (t) => {
  const { operations } = fakeGraphics(t);
  const { api } = fixture();
  const session = await openTabCapture(api, scope);
  t.after(() => session.close());
  const image = await session.frame();

  assert.equal(image.regionsMasked, 2);
  assert.deepEqual([image.width, image.height], [200, 160]);
  assert.deepEqual(image.viewport, { width: 100, height: 80 });
  assert.equal('region' in image, false);
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'mask', 'encode', 'close']);
});

test('invalid or nonintersecting CSS bounds are rejected before requesting raw pixels', async (t) => {
  const { api, calls, listeners } = fixture();
  await assert.rejects(openTabCapture(api, { ...scope, region: { x: -1, y: 0, width: 3, height: 8 } }), /integer viewport CSS/);
  const session = await openTabCapture(api, { ...scope, region: { x: 100, y: 0, width: 1, height: 8 } });
  t.after(() => session.close());
  await assert.rejects(session.frame(), /starts outside the visible viewport/);
  assert.equal(calls.length, 0);
  assert.equal(listeners.size, 0);
});

test('regional capture rejects a transient replacement of the exact shared document', async (t) => {
  const { operations } = fakeGraphics(t);
  const { api, listeners } = fixture((commit) => {
    commit({ tabId: scope.tabId, frameId: 0, documentId: 'other-document' });
    commit({ tabId: scope.tabId, frameId: 0, documentId: scope.documentId });
  });
  const session = await openTabCapture(api, { ...scope, region: { x: 0, y: 0, width: 2, height: 3 } });
  t.after(() => session.close());
  await assert.rejects(session.frame(), /shared page changed during capture/);
  assert.deepEqual(operations, []);
  assert.equal(listeners.size, 0);
});

test('element screenshots mask before cropping and remain bound to the exact ref geometry', async (t) => {
  const { operations } = fakeGraphics(t);
  const selection = { x: 11, y: 26, width: 8, height: 10 };
  const target = { role: 'button', label: 'Export' };
  let checks = 0;
  let shifted = false;
  const { api } = fixture(undefined, ({ elementRef }) => {
    assert.equal(elementRef, 'latest-element');
    checks++;
    return { ...geometry, selection, target, elementGeometry: [11.2 + (shifted && checks === 4 ? 0.1 : 0), 26.7, 18.9, 35.7] };
  });
  const session = await openTabCapture(api, { ...scope, elementRef: 'latest-element' });
  t.after(() => session.close());
  const image = await session.frame();
  assert.deepEqual(image.target, target);
  assert.deepEqual(image.region, selection);
  assert.equal(image.regionsMasked, 1);
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'mask', 'draw', 'encode', 'close']);
  shifted = true;
  await assert.rejects(session.frame(), /page shifted during capture/);
  assert.equal(checks, 4);
});
