import assert from 'node:assert/strict';
import test from 'node:test';
import { captureTab, openTabCapture } from '../../../src/chrome/capture.js';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createDialogTracker } from '../../../src/chrome/dialogs.js';
import { createController } from '../../../src/core/controller/index.js';
import { encodeCapturePreview } from '../../../src/webext/capture.js';

const scope = { tabId: 3, origin: 'https://fixture.test', documentId: 'fixture-document' };
const geometry = {
  x: 5, y: 45, width: 100, height: 80,
  rects: [[12, 27, 1, 2], [91, 61, 3, 4]],
};

const unzoomed = () => ({ cssVisualViewport: { zoom: 1 } });

function fixture(onCapture = () => {}, onMask = () => geometry, layout = unzoomed) {
  const listeners = new Set();
  const calls = [];
  const api = {
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target, method, params) => {
        calls.push({ method, params });
        if (method === 'Page.getLayoutMetrics') return layout();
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

function fakeGraphics(t, {
  width = 200,
  height = 160,
  encode = () => new Blob(['masked jpeg'], { type: 'image/jpeg' }),
} = {}) {
  const operations = [];
  const bitmap = { width, height, close: () => operations.push({ type: 'close' }) };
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
    async convertToBlob(options) {
      operations.push({ type: 'encode', target: this, options });
      return encode(this, options);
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

  assert.deepEqual(calls[1], { method: 'Page.captureScreenshot', params: {
    format: 'jpeg', quality: 68, fromSurface: true, captureBeyondViewport: false,
    clip: { x: 5, y: 45, width: 100, height: 80, scale: 1 },
  } });
  assert.deepEqual(image, {
    mimeType: 'image/jpeg', data: btoa('masked jpeg'), width: 20, height: 40, regionsMasked: 1,
    viewport: { width: 100, height: 80 },
    region: { x: 90, y: 60, width: 10, height: 20 },
  });
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'encode', 'close']);
  assert.equal(operations[0].source, bitmap);
  assert.deepEqual(operations[0].bounds, [180, 120, 20, 40, 0, 0, 20, 40], 'crop raw pixels before any scaling');
  assert.deepEqual(operations[1].bounds, [-2, -2, 14, 16], 'mask in crop coordinates and skip masks outside it');
  assert.equal(operations[1].target, operations[0].target);
  assert.equal(operations[2].target, operations[0].target);
  assert.equal(listeners.size, 0);
});

test('a small region of a wide viewport keeps native pixels and a large one is scaled after cropping', async (t) => {
  const { operations, bitmap } = fakeGraphics(t, { width: 1920, height: 1080 });
  const wide = { x: 0, y: 0, width: 1920, height: 1080, rects: [[150, 150, 20, 10], [1700, 100, 40, 20]] };
  const { api, calls } = fixture(undefined, () => wide);
  const session = await openTabCapture(api, { ...scope, region: { x: 100, y: 100, width: 300, height: 200 } });
  const zoomed = await session.frame();
  await session.close();
  assert.equal(calls[1].params.clip.scale, 1, 'request the viewport at native resolution for a small region');
  assert.deepEqual([zoomed.width, zoomed.height, zoomed.regionsMasked], [300, 200, 1]);
  assert.deepEqual(operations[0].bounds, [100, 100, 300, 200, 0, 0, 300, 200]);
  assert.deepEqual(operations[1].bounds, [46, 46, 28, 18]);

  operations.length = 0;
  Object.assign(bitmap, { width: 2000, height: 1080 });
  Object.assign(wide, { width: 4000, height: 2160 });
  const broad = await openTabCapture(api, { ...scope, region: { x: 0, y: 0, width: 4000, height: 2000 } });
  t.after(() => broad.close());
  const scaled = await broad.frame();
  assert.equal(calls.at(-1).params.clip.scale, 0.5, 'size the request by the region');
  assert.deepEqual([scaled.width, scaled.height, scaled.regionsMasked], [2000, 1000, 2]);
  assert.deepEqual(operations[0].bounds, [0, 0, 2000, 1000, 0, 0, 2000, 1000]);
  assert.deepEqual(operations[1].bounds, [71, 71, 18, 13]);
  assert.deepEqual(operations[2].bounds, [846, 46, 28, 18], 'masks follow the post-crop scale');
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

test('a viewport image reports pointer readiness and keeps only unmasked pointer samples', async (t) => {
  fakeGraphics(t);
  let ready = true;
  const { api } = fixture(undefined, ({ pictureId }) => {
    assert.equal(pictureId, 'fixture-picture', 'use the same picture scope for both mask reads');
    return { ...geometry, picture: { ready } };
  });
  const session = await openTabCapture(api, { ...scope, pictureId: 'fixture-picture' });
  t.after(() => session.close());
  const position = { x: 0.5, y: 0.5, ageMs: 12 };
  const click = { x: 0.12, y: 0.35, ageMs: 9 };
  const image = await session.frame(scope.documentId, async () => ({ position, click }));
  assert.equal(image.pointerReady, true, 'report pointer readiness when both reads confirm it');
  assert.deepEqual(image.pointer, { position }, 'omit a click over a masked region');
  ready = false;
  const noOverlay = await session.frame();
  assert.equal(Object.hasOwn(noOverlay, 'pointerReady'), false, 'omit readiness when the picture is not ready');
  assert.equal(Object.hasOwn(noOverlay, 'pointer'), false, 'omit pointer data when it was not requested');
});

test('a viewport image omits pointer samples within eight pixels of a mask', async (t) => {
  fakeGraphics(t);
  const { api } = fixture();
  const send = api.debugger.sendCommand.bind(api.debugger, { tabId: scope.tabId });
  const session = await openTabCapture(api, { ...scope, session: { send } });
  t.after(() => session.close());

  const position = { x: 0.05, y: 0.35, ageMs: 12 };
  const click = { x: 0.5, y: 0.5, ageMs: 9 };
  const image = await session.frame(scope.documentId, async () => ({ position, click }));

  assert.deepEqual(image.pointer, { click }, 'omit the position seven pixels from the mask and keep the click');

  const outside = await session.frame(scope.documentId, async () => ({ position: { x: 1, y: 0.5, ageMs: 4 } }));
  assert.deepEqual(
    outside.pointer ?? {},
    {},
    'omit a missing click and a position on the right edge, outside the visible range',
  );
});

test('invalid or nonintersecting CSS bounds are rejected before requesting raw pixels', async (t) => {
  const { api, calls, listeners } = fixture();
  for (const invalid of [
    null, { x: -1 }, { x: 32768 }, { y: -1 }, { y: 32768 },
    { width: 0 }, { width: 32769 }, { height: 0 }, { height: 32769 }, { x: 0.5 },
  ]) {
    const region = invalid && { x: 0, y: 0, width: 3, height: 8, ...invalid };
    await assert.rejects(openTabCapture(api, { ...scope, region }), /integer viewport CSS/,
      'reject out-of-range or noninteger CSS coordinates and dimensions');
  }
  const session = await openTabCapture(api, { ...scope, region: { x: 100, y: 0, width: 1, height: 8 } });
  t.after(() => session.close());
  await assert.rejects(session.frame(), /starts outside the visible viewport/);
  assert.equal(calls.length, 0);
  assert.equal(listeners.size, 0);
});

test('capture rejects missing or mismatched mask probe replies before requesting pixels', async () => {
  const cases = [
    ['a different document', [{ documentId: 'other-document', result: geometry }]],
    ['an empty reply', []],
    ['a reply with no result', [{ documentId: scope.documentId }]],
  ];

  for (const [label, reply] of cases) {
    const { api, calls, listeners } = fixture();
    api.scripting.executeScript = async () => reply;
    const send = api.debugger.sendCommand.bind(api.debugger, { tabId: scope.tabId });

    await assert.rejects(
      captureTab(api, { ...scope, session: { send } }),
      { message: 'The page changed before capture.' },
      `report the page change for ${label}`,
    );
    assert.deepEqual(calls, [], `request no pixels for ${label}`);
    assert.equal(listeners.size, 0, `remove the navigation listener for ${label}`);
  }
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
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'encode', 'close']);
  assert.deepEqual(operations[0].bounds, [22, 52, 16, 20, 0, 0, 16, 20]);
  shifted = true;
  await assert.rejects(session.frame(), /page shifted during capture/);
  assert.equal(checks, 4);
});

const fullGeometry = { x: 0, y: 45, width: 100, height: 80, documentSize: { width: 100, height: 240 },
  pixelRatio: 1, rects: [[12, 177, 8, 12]] };
const fullLayout = {
  cssContentSize: { x: 0, y: 0, ...fullGeometry.documentSize },
  cssLayoutViewport: { pageX: 0, pageY: 45, clientWidth: 100, clientHeight: 80 },
  cssVisualViewport: { pageX: 0, pageY: 45, clientWidth: 100, clientHeight: 80, offsetX: 0, offsetY: 0, scale: 1, zoom: 1 },
};

test('a full-page frame masks document coordinates below the viewport before encoding', async (t) => {
  const { operations } = fakeGraphics(t, { width: 100, height: 240 });
  const phases = [];
  const { api, calls } = fixture(undefined, ({ fullPage }) => {
    phases.push(fullPage);
    return fullGeometry;
  }, () => fullLayout);
  const session = await openTabCapture(api, { ...scope, fullPage: true });
  t.after(() => session.close());

  const image = await session.frame();
  assert.deepEqual(calls.map(({ method }) => method), ['Page.getLayoutMetrics', 'Page.captureScreenshot', 'Page.getLayoutMetrics']);
  assert.deepEqual(calls[1].params, { format: 'png', fromSurface: true, captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: 100, height: 240, scale: 1 } });
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'encode', 'close']);
  assert.deepEqual(operations[1].bounds, [8, 173, 16, 20]);
  assert.deepEqual(image.documentSize, fullGeometry.documentSize);
  assert.deepEqual(image.viewport, { width: 100, height: 80 });
  assert.equal(image.regionsMasked, 1);
  assert.equal(Object.hasOwn(image, 'pointerReady'), false);
  assert.deepEqual(phases.map(({ phase }) => phase), ['start', 'finish', 'cancel']);
  assert.equal(new Set(phases.map(({ id }) => id)).size, 1);
});

test('a full-page frame rejects geometry disagreement and mask movement before rendering', async (t) => {
  const { operations } = fakeGraphics(t, { width: 100, height: 240 });
  let layout;
  const { api, calls } = fixture(undefined, ({ fullPage }) => fullPage.phase === 'finish'
    ? { ...fullGeometry, rects: [[8, 180, 8, 12]] } : fullGeometry, () => layout);
  const session = await openTabCapture(api, { ...scope, fullPage: true });
  t.after(() => session.close());
  for (const [field, change] of [
    ['cssContentSize', null],
    ['cssContentSize', { x: 1 }],
    ['cssContentSize', { y: 1 }],
    ['cssContentSize', { width: 101 }],
    ['cssContentSize', { height: 241 }],
    ['cssLayoutViewport', { pageX: 1 }],
    ['cssLayoutViewport', { pageY: 46 }],
    ['cssLayoutViewport', { clientWidth: 101 }],
    ['cssLayoutViewport', { clientHeight: 81 }],
    ['cssVisualViewport', null],
  ]) {
    layout = { ...fullLayout, [field]: change && { ...fullLayout[field], ...change } };
    await assert.rejects(session.frame(), /reported different full-page geometry/,
      'reject a mismatch between Chrome and page geometry');
    assert.deepEqual(calls.splice(0).map(({ method }) => method), ['Page.getLayoutMetrics'],
      'request no pixels when layout validation fails');
  }
  layout = fullLayout;
  await assert.rejects(session.frame(), /page shifted during capture/);
  assert.deepEqual(operations.map(({ type }) => type), ['close'], 'the discarded pixels are released unrendered');
});

test('a zoomed page is requested in device pixels and measured in CSS pixels', async (t) => {
  const { operations } = fakeGraphics(t);
  const { api, calls } = fixture(undefined, undefined, () => ({ cssVisualViewport: { zoom: 1.25 } }));
  const session = await openTabCapture(api, scope);
  t.after(() => session.close());

  const image = await session.frame();
  assert.deepEqual(calls[1].params.clip, { x: 6.25, y: 56.25, width: 125, height: 100, scale: 1 });
  assert.deepEqual(image.viewport, { width: 100, height: 80 });
  assert.deepEqual(operations[1].bounds, [20, 50, 10, 12], 'masks follow the CSS size of the page');
});

test('a full-page frame of a zoomed page allows one pixel of rounding', async (t) => {
  const { operations } = fakeGraphics(t, { width: 110, height: 264 });
  const zoomed = { ...fullLayout.cssVisualViewport, zoom: 1.1, clientWidth: 100.6, clientHeight: 80.4 };
  const layout = { ...fullLayout, cssContentSize: { x: 0, y: 0, width: 99, height: 239 }, cssVisualViewport: zoomed };
  const page = { ...fullGeometry, pixelRatio: 1.1, width: 100.6, height: 80.4 };
  let current = layout;
  const { api, calls } = fixture(undefined, () => page, () => current);
  const session = await openTabCapture(api, { ...scope, fullPage: true });
  t.after(() => session.close());

  await session.frame();
  const { x, y, width, height, scale } = calls[1].params.clip;
  assert.deepEqual([x, y, Math.round(width), Math.round(height), scale], [0, 0, 110, 264, 1]);
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'encode', 'close']);
  current = { ...layout, cssContentSize: { ...layout.cssContentSize, height: 238 } };
  await assert.rejects(session.frame(), /reported different full-page geometry/);
});

test('a full-page capture rejects a scroll change across debugger attachment and detachment', async (t) => {
  fakeGraphics(t, { width: 100, height: 240 });
  const phases = [];
  let detached = false;
  const { api } = fixture(undefined, ({ fullPage }) => {
    phases.push(fullPage.phase);
    if (fullPage.phase === 'position') return { x: 0, y: detached ? 46 : 45 };
    return fullGeometry;
  }, () => fullLayout);
  api.debugger.detach = async () => { detached = true; };
  await assert.rejects(captureTab(api, { ...scope, fullPage: true }), /scroll position changed/);
  assert.deepEqual(phases, ['position', 'start', 'finish', 'cancel', 'position']);
});

test('a full-page capture returns the masked image when the scroll position stays stable', async (t) => {
  fakeGraphics(t, { width: 100, height: 240 });
  const scroll = { x: fullGeometry.x, y: fullGeometry.y };
  const phases = [];
  const { api } = fixture(
    undefined,
    ({ fullPage }) => {
      phases.push(fullPage.phase);
      return fullPage.phase === 'position' ? { ...scroll } : fullGeometry;
    },
    () => fullLayout,
  );
  const send = api.debugger.sendCommand.bind(api.debugger, { tabId: scope.tabId });

  const image = await captureTab(api, { ...scope, fullPage: true, session: { send } });

  assert.deepEqual(
    image,
    {
      mimeType: 'image/jpeg',
      data: btoa('masked jpeg'),
      width: 100,
      height: 240,
      regionsMasked: 1,
      viewport: { width: 100, height: 80 },
      documentSize: fullGeometry.documentSize,
      scroll,
    },
    'return the encoded full-page image with the verified scroll position',
  );
  assert.deepEqual(phases, ['position', 'start', 'finish', 'cancel', 'position'], 'probe scroll around capture');
});

test('a full-page frame captures a pinch-zoomed page', async (t) => {
  fakeGraphics(t, { width: 100, height: 240 });
  const pinched = { pageX: 30, pageY: 60, clientWidth: 50, clientHeight: 40, offsetX: 30, offsetY: 15, scale: 2, zoom: 1 };
  const { api } = fixture(undefined, () => fullGeometry, () => ({ ...fullLayout, cssVisualViewport: pinched }));
  const session = await openTabCapture(api, { ...scope, fullPage: true });
  t.after(() => session.close());

  assert.deepEqual((await session.frame()).documentSize, fullGeometry.documentSize);
});

test('full-page limits reject unsupported document and scroll geometry before requesting raw pixels', async (t) => {
  const invalid = [
    ['fractional document bounds', { documentSize: { width: 100.5, height: 240 } }],
    ['nonfinite scroll offset', { x: Infinity }],
    ['negative horizontal scroll offset', { x: -1 }],
    ['negative vertical scroll offset', { y: -1 }],
    ['viewport too far right', { x: 1 }],
    ['viewport below the document', { y: 161 }],
    ['nonfinite pixel ratio', { pixelRatio: NaN }],
    ['zero pixel ratio', { pixelRatio: 0 }],
  ];
  let dimensions;
  const phases = [];
  const { api, calls, listeners } = fixture(undefined, ({ fullPage }) => {
    phases.push(fullPage.phase);
    return { ...fullGeometry, ...dimensions };
  });
  const session = await openTabCapture(api, { ...scope, fullPage: true });
  t.after(() => session.close());

  for (const [label, value] of invalid) {
    dimensions = value;
    await assert.rejects(session.frame(), /unsupported geometry/, label);
    assert.deepEqual(phases.splice(0), ['start', 'cancel'], label);
    assert.equal(listeners.size, 0, label);
  }
  assert.deepEqual(calls, []);
});

test('full-page capture scales the PNG request for DPR and discards an unexpected bitmap before masking', async (t) => {
  const { operations, bitmap } = fakeGraphics(t, { width: 2002, height: 4000 });
  const page = { ...fullGeometry, pixelRatio: 2, documentSize: { width: 1000, height: 2000 }, rects: [[100, 1000, 60, 100]] };
  const layout = { ...fullLayout, cssContentSize: { x: 0, y: 0, ...page.documentSize } };
  const { api, calls } = fixture(undefined, () => page, () => layout);
  const session = await openTabCapture(api, { ...scope, fullPage: true });
  t.after(() => session.close());

  await assert.rejects(session.frame(), /unexpected full-page image dimensions/);
  assert.deepEqual(calls[1].params.clip, { x: 0, y: 0, width: 1000, height: 2000, scale: 1 });
  assert.deepEqual(operations.splice(0).map(({ type }) => type), ['close']);

  bitmap.width = 2000;
  const image = await session.frame();
  assert.deepEqual([image.width, image.height], [2000, 4000]);
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'encode', 'close']);
  assert.deepEqual(operations[1].bounds, [196, 1996, 128, 208]);
});

test('a change in Chrome CSS geometry after capture reaches neither rendering nor the session', async (t) => {
  const { operations } = fakeGraphics(t, { width: 100, height: 240 });
  let rawCaptured = false;
  const phases = [];
  const { api, calls } = fixture(() => { rawCaptured = true; }, ({ fullPage }) => {
    phases.push(fullPage.phase);
    if (fullPage.phase === 'position') return { x: fullGeometry.x, y: fullGeometry.y };
    return fullGeometry;
  }, () => rawCaptured
    ? { ...fullLayout, cssVisualViewport: { ...fullLayout.cssVisualViewport, pageY: 46 } } : fullLayout);
  const tab = { id: scope.tabId, url: scope.origin + '/fixture' };
  const owner = 'mcp:fixture';
  const controller = createController({
    browser: {
      tab: async () => tab,
      hasAccess: async () => true,
      frames: async () => [{ frameId: 0, documentLifecycle: 'active', documentId: scope.documentId, url: tab.url }],
    },
    capture: { screenshot: (target) => captureTab(api, target) },
  });
  controller.connect(owner, 'Fixture client');
  await controller.share({ tabId: scope.tabId, origin: scope.origin, owner, panel: owner });

  await assert.rejects(controller.call(owner, 'browser_screenshot', { args: { tabId: scope.tabId, fullPage: true } }), /reported different full-page geometry/);
  assert.deepEqual(calls.map(({ method }) => method), ['Page.getLayoutMetrics', 'Page.captureScreenshot', 'Page.getLayoutMetrics']);
  assert.deepEqual(phases, ['position', 'start', 'cancel']);
  assert.deepEqual(operations.map(({ type }) => type), ['close'], 'the discarded pixels are released unrendered');
});

test('cancelling a full-page capture discards raw bytes and releases capture state', async (t) => {
  const { operations } = fakeGraphics(t, { width: 100, height: 240 });
  const abort = new AbortController();
  const phases = [];
  const { api, calls, listeners } = fixture(() => abort.abort(new Error('Capture cancelled by user.')), ({ fullPage }) => {
    phases.push(fullPage.phase);
    return fullPage.phase === 'position' ? { x: fullGeometry.x, y: fullGeometry.y } : fullGeometry;
  }, () => fullLayout);
  let detaches = 0;
  api.debugger.detach = async () => { detaches++; };

  await assert.rejects(captureTab(api, { ...scope, fullPage: true, signal: abort.signal }), /Capture cancelled by user/);
  assert.deepEqual(calls.map(({ method }) => method), ['Page.getLayoutMetrics', 'Page.captureScreenshot']);
  assert.deepEqual(phases, ['position', 'start', 'cancel']);
  assert.deepEqual(operations, []);
  assert.equal(listeners.size, 0);
  assert.equal(detaches, 1);
});

test('full-page byte retries resize only masked pixels and reject an image that stays over budget', async (t) => {
  const { operations, bitmap } = fakeGraphics(t, {
    width: 100,
    height: 240,
    encode: ({ width }) => new Blob([new Uint8Array(width < 100 && !forceOversized ? 2000 : 3600)], { type: 'image/jpeg' }),
  });
  let forceOversized = false;
  const { api } = fixture(undefined, () => fullGeometry, () => fullLayout);
  const session = await openTabCapture(api, { ...scope, fullPage: true, imageBytes: 4000 });
  t.after(() => session.close());

  const image = await session.frame();
  const [rawDraw, mask, , resizedDraw] = operations;
  assert.deepEqual(operations.map(({ type }) => type), ['draw', 'mask', 'encode', 'draw', 'encode', 'close']);
  assert.equal(rawDraw.source, bitmap);
  assert.equal(resizedDraw.source, mask.target);
  assert.ok(resizedDraw.target.width < mask.target.width);
  assert.ok(image.data.length <= 4000);

  operations.length = 0;
  forceOversized = true;
  await assert.rejects(session.frame(), /masked image exceeds the tool size limit/);
  assert.deepEqual(operations.filter(({ type }) => type === 'encode').map(({ options }) => options.quality),
    [0.58, ...Array(30).fill(0.48)]);
  assert.equal(operations.at(-1).type, 'close');
});

test('a watched tab uses the same transport for standalone and borrowed masked capture', async (t) => {
  fakeGraphics(t);
  const { api } = fixture();
  api.debugger.onEvent = { addListener() {} };
  api.debugger.onDetach = { addListener() {} };
  const attach = t.mock.method(api.debugger, 'attach');
  const detach = t.mock.method(api.debugger, 'detach');
  const dialogs = createDialogTracker(api, { onChange() {} });
  t.after(() => dialogs.stop(scope.tabId));
  await dialogs.watch({ ...scope, check: async () => {} });

  const pointer = await acquireDebugger(api, { ...scope, kind: 'operation' });
  try {
    await assert.rejects(captureTab(api, scope), /current Chrome debugger activity/);
    const borrowed = await captureTab(api, { ...scope, session: pointer });
    assert.equal(borrowed.regionsMasked, 2);
    await pointer.send('Input.dispatchMouseEvent');
  } finally {
    await pointer.close();
  }
  const standalone = await captureTab(api, scope);
  assert.equal(standalone.regionsMasked, 2);
  assert.equal(dialogs.status(scope.tabId).watching, true);
  assert.equal(attach.mock.callCount(), 1);
  assert.equal(detach.mock.callCount(), 0);
  await dialogs.stop(scope.tabId);
  assert.equal(detach.mock.callCount(), 1);
});

test('a collapsed or non-finite viewport is rejected before requesting raw pixels', async () => {
  let dimensions;
  const { api, calls, listeners } = fixture(undefined, () => ({ ...geometry, ...dimensions }));
  const session = await openTabCapture(api, { ...scope, session: { send: api.debugger.sendCommand } });
  try {
    for (const viewport of [{ width: 0 }, { height: Infinity }]) {
      dimensions = viewport;
      await assert.rejects(session.frame(), /no visible viewport to capture/, 'reject invalid viewport dimensions');
    }
    assert.deepEqual(calls, [], 'no screenshot command was sent');
    assert.equal(listeners.size, 0, 'each failed frame removes the navigation listener');
  } finally {
    await session.close();
  }
});

test('capture closes its lease when the debugger detaches during the banner delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, calls } = fixture();
  const bound = Promise.withResolvers();
  const listeners = new Set();
  api.debugger.onDetach = {
    addListener: (listener) => {
      listeners.add(listener);
      bound.resolve();
    },
    removeListener: (listener) => listeners.delete(listener),
  };
  const starting = openTabCapture(api, scope);
  const rejected = assert.rejects(starting, /debugger session ended/, 'a detached lease cannot start capture');
  await bound.promise;
  await new Promise((resolve) => setImmediate(resolve));
  for (const listener of listeners) listener({ tabId: scope.tabId });
  t.mock.timers.tick(200);
  await rejected;
  assert.deepEqual(calls, [], 'capture issued no debugger commands');
  assert.equal(listeners.size, 0, 'the debugger listener was removed');
});

test('a failed full-page mask cleanup leaves the original capture failure intact', async () => {
  const { api, listeners } = fixture(undefined, ({ fullPage }) => {
    if (fullPage.phase === 'cancel') throw new Error('The previous document is gone.');
    return { error: 'The page could not prepare capture masks.' };
  });
  const session = await openTabCapture(api, { ...scope, fullPage: true, session: {} });
  try {
    await assert.rejects(session.frame(), /could not prepare capture masks/, 'cleanup preserves the original failure');
    assert.equal(listeners.size, 0, 'the navigation listener is still removed');
  } finally {
    await session.close();
  }
});

test('recording capture translates pointer and click markers into the crop', async (t) => {
  fakeGraphics(t);
  const { api } = fixture();
  const session = await openTabCapture(api, { ...scope, region: { x: 30, y: 10, width: 40, height: 40 } });
  t.after(() => session.close());
  const position = { x: 0.5, y: 0.375, ageMs: 30 };
  const click = { x: 0.7, y: 0.375, ageMs: 90 };
  const image = await session.frame(scope.documentId, async () => ({ position, click }));
  assert.deepEqual(image.pointer, { position: { x: 0.5, y: 0.5, ageMs: 30 }, click: { x: 1, y: 0.5, ageMs: 90 } });
});

test('a clip shares its debugger with a screenshot and serializes their frame probes', async (t) => {
  fakeGraphics(t);
  const { api, calls } = fixture();
  const [clip, shot] = await Promise.all([openTabCapture(api, { ...scope, kind: 'recording' }), openTabCapture(api, scope)]);
  t.after(() => Promise.all([clip.close(), shot.close()]));
  const gate = Promise.withResolvers();
  const first = clip.frame(scope.documentId, () => gate.promise);
  const second = shot.frame();
  await new Promise((resolve) => setImmediate(resolve));
  const methods = ['Page.getLayoutMetrics', 'Page.captureScreenshot'];
  assert.deepEqual(calls.map(({ method }) => method), methods);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(calls.map(({ method }) => method), [...methods, ...methods]);
});

test('explicit capture encodes lossless pixels and retains the requested resolution beside a small preview', async (t) => {
  const { operations } = fakeGraphics(t, {
    encode: ({ width }, options) => new Blob([new Uint8Array(width >= 100 ? 5000 : 200)], { type: options.type }),
  });
  const { api, calls } = fixture(undefined, () => ({ ...geometry, pixelRatio: 2 }));
  const session = await openTabCapture(api, { ...scope, imageBytes: 4000, settings: { format: 'png', scale: 'css' } });
  t.after(() => session.close());
  const result = await session.frame();
  assert.equal(calls[1].params.format, 'png');
  assert.equal(calls[1].params.quality, undefined);
  assert.equal(result.mimeType, 'image/png');
  assert.deepEqual([result.retained.width, result.retained.height, result.retained.bytes.byteLength], [100, 80, 5000]);
  assert.ok(result.width < 100);
  assert.ok(operations.filter(({ type }) => type === 'encode').every(({ options }) => options.quality === undefined));
});

test('explicit zero quality is preserved and a substituted encoder is reported', async (t) => {
  const { operations } = fakeGraphics(t);
  const { api } = fixture(undefined, () => ({ ...geometry, pixelRatio: 2 }));
  const session = await openTabCapture(api, { ...scope, settings: { format: 'jpeg', quality: 0, scale: 'device' } });
  t.after(() => session.close());
  const result = await session.frame();
  assert.equal(operations.find(({ type }) => type === 'encode').options.quality, 0);
  assert.deepEqual([result.width, result.height, result.scale], [200, 160, 'device']);
  const webp = await openTabCapture(api, { ...scope, settings: { format: 'webp' }, session: {
    send: async (method) => method === 'Page.getLayoutMetrics' ? unzoomed() : { data: btoa('synthetic screenshot') },
  } });
  await assert.rejects(webp.frame(), /did not encode the requested image\/webp/);
});

test('masked comparison geometry uses the crop, preserves fit retention, and supports scale or quality by itself', async (t) => {
  fakeGraphics(t, {
    encode: ({ width }, options) => new Blob([new Uint8Array(width > 50 ? 4400 : 100)], { type: options.type }),
  });
  const { api, calls } = fixture(undefined, () => ({ ...geometry, pixelRatio: 2 }));
  const region = { x: 20, y: 20, width: 40, height: 40 };
  const screenshot = (settings) => captureTab(api, { ...scope, region, settings, imageBytes: 4000 });
  const kept = await screenshot({ retain: true, compare: true });
  assert.deepEqual(kept.pixels.geometry.area, region);
  assert.equal(kept.retained.width, kept.width);
  assert.equal(kept.scale, 'fit');
  assert.ok(kept.retained.width < kept.pixels.canvas.width);
  const css = await screenshot({ scale: 'css', compare: true });
  assert.equal(css.width, 40);
  assert.equal(css.scale, 'css');
  assert.equal(css.retained, undefined);
  const withQuality = await screenshot({ quality: 0 });
  assert.equal(withQuality.pixels, undefined);
  assert.equal(calls.filter(({ method }) => method === 'Page.captureScreenshot').at(-1).params.format, 'png');
  const viewport = await captureTab(api, { ...scope, settings: { compare: true } });
  assert.deepEqual(viewport.pixels.geometry.area, { x: 0, y: 0, width: geometry.width, height: geometry.height });
  const canvas = new OffscreenCanvas(60, 60);
  assert.ok((await encodeCapturePreview(canvas, { mimeType: 'image/jpeg', imageBytes: 4000 })).width < 60);
});
