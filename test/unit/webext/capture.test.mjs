import assert from 'node:assert/strict';
import test from 'node:test';
import {
  captureViewport,
  fullPageClip,
  maskCapture,
  stitchCapture,
  validateRegion,
  verifyCaptureGeometry,
  visibleRegion,
} from '../../../src/webext/capture.js';

// The Chrome and Firefox capture adapters exercise the full pipeline. These cases pin the shared geometry rules.
test('screenshot regions must be integer viewport rectangles and are clamped to the visible viewport', () => {
  assert.equal(validateRegion(undefined), undefined);
  assert.deepEqual(validateRegion({ x: 0, y: 1, width: 2, height: 3, extra: true }), {
    x: 0,
    y: 1,
    width: 2,
    height: 3,
  });
  for (const region of [null, { x: 0, y: 0, width: 0, height: 1 }, { x: 0.5, y: 0, width: 1, height: 1 }]) {
    assert.throws(() => validateRegion(region), /nonnegative integer viewport CSS coordinates/);
  }
  const viewport = { width: 100, height: 80 };
  assert.equal(visibleRegion(undefined, viewport), undefined);
  assert.deepEqual(visibleRegion({ x: 90, y: 70, width: 40, height: 40 }, viewport), {
    x: 90,
    y: 70,
    width: 10,
    height: 10,
  });
  assert.throws(() => visibleRegion({ x: 100, y: 0, width: 1, height: 1 }, viewport), /starts outside/);
});

test('full-page clips scale to the image limit and captures need a stable, nonempty viewport', () => {
  const page = { documentSize: { width: 1100, height: 6000 }, x: 0, y: 0, width: 1100, height: 700, pixelRatio: 2 };
  assert.deepEqual(fullPageClip(page), { x: 0, y: 0, width: 1100, height: 6000, scale: 8000 / 12_000 });
  assert.equal(fullPageClip(page, 'device').scale, 1);
  assert.equal(fullPageClip(page, 'css').scale, 0.5);
  assert.equal(fullPageClip({ ...page, width: 1100.4 }).width, 1100, 'accept the fractional viewport of a zoomed page');
  assert.deepEqual(captureViewport({ width: 3, height: 4 }), { width: 3, height: 4 });
  assert.throws(() => captureViewport({ width: 0, height: 4 }), /no visible viewport/);
  verifyCaptureGeometry({ x: 1 }, { x: 1 });
  assert.throws(() => verifyCaptureGeometry({ x: 1 }, { x: 2 }), { name: 'CaptureGeometryChanged' });
});

test('a small page is captured in one piece and a large one is joined from tiles', async (t) => {
  const drawn = [];
  const originals = ['OffscreenCanvas', 'createImageBitmap'].map((name) => [name, globalThis[name]]);
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      Object.assign(this, { width, height });
    }
    getContext() {
      return { drawImage: (bitmap, ...bounds) => drawn.push(bounds) };
    }
  };
  globalThis.createImageBitmap = async ({ width, height }) => ({ width, height });
  t.after(() => originals.forEach(([name, value]) => (globalThis[name] = value)));
  let closed = 0;
  const tiles = [];
  const capture = async (tile) => {
    tiles.push(tile);
    return { close: () => closed++ };
  };
  await stitchCapture({ x: 0, y: 0, width: 100, height: 100, scale: 1 }, 1, capture);
  assert.equal(tiles.length, 1);
  assert.equal(drawn.length, 0);
  tiles.length = 0;
  const image = await stitchCapture({ x: 0, y: 0, width: 1000, height: 5000, scale: 1 }, 2, capture);
  assert.deepEqual([image.width, image.height], [2000, 10_000]);
  assert.deepEqual(
    tiles.map(({ y, height }) => [y, height]),
    [
      [0, 2048],
      [2048, 2048],
      [4096, 904],
    ],
  );
  assert.deepEqual(drawn.at(-1), [0, 8192, 2000, 1808]);
  assert.equal(closed, 3);
  const huge = { x: 0, y: 0, width: 1000, height: 40_000, scale: 1 };
  await assert.rejects(stitchCapture(huge, 1, capture), /larger than a browser canvas/);
});

test('viewport coordinate and dimension limits are inclusive', () => {
  for (const [key, accepted, rejected] of [
    ['x', [0, 32767], [-1, 32768]],
    ['y', [0, 32767], [-1, 32768]],
    ['width', [1, 32768], [0, 32769]],
    ['height', [1, 32768], [0, 32769]],
  ]) {
    const baseline = { x: 0, y: 0, width: 1, height: 1 };
    for (const value of accepted) {
      const region = { ...baseline, [key]: value };
      assert.deepEqual(validateRegion(region), region);
    }
    for (const value of rejected) {
      assert.throws(() => validateRegion({ ...baseline, [key]: value }), /positive integer dimensions/);
    }
  }
  const viewport = { width: 100, height: 80 };
  assert.deepEqual(visibleRegion({ x: 99, y: 79, width: 2, height: 2 }, viewport), {
    x: 99,
    y: 79,
    width: 1,
    height: 1,
  });
  assert.throws(() => visibleRegion({ x: 0, y: 80, width: 1, height: 1 }, viewport), /starts outside/);
});

test('the full-page renderer accepts any size and needs a positive pixel ratio', () => {
  for (const [width, height, pixelRatio, supported] of [
    [20_000, 1, 1, true],
    [1, 100_000, 5, true],
    [8000, 1, 1, true],
    [8000, 1, 0, false],
    [1.5, 1, 1, false],
  ]) {
    const page = { documentSize: { width, height }, x: 0, y: 0, width, height, pixelRatio };
    if (supported) {
      assert.deepEqual(fullPageClip(page), {
        x: 0,
        y: 0,
        width,
        height,
        scale: Math.min(1, 8000 / (Math.max(width, height) * pixelRatio)),
      });
    } else assert.throws(() => fullPageClip(page), /unsupported geometry/);
  }
});

test('explicit full-page capture chooses CSS or device pixels and preserves the browser bounds', () => {
  const page = { documentSize: { width: 1000, height: 2000 }, x: 0, y: 0, width: 1000, height: 700, pixelRatio: 2 };
  assert.equal(fullPageClip(page, 'css').scale, 0.5);
  assert.equal(fullPageClip(page, 'device').scale, 1);
});

// Each frame ID answers with its own mask, or fails as a frame the extension may not script does.
function framedApi(top, frames) {
  const calls = [];
  return {
    calls,
    scripting: {
      executeScript: async ({ target, args: [operation] }) => {
        const [documentId] = target.documentIds ?? [];
        calls.push(operation);
        if (documentId === 'main') return [{ documentId, result: top }];
        const { reply } = frames.find((frame) =>
          documentId ? frame.documentId === documentId : frame.frameId === target.frameIds[0],
        );
        if (reply instanceof Error) throw reply;
        return [{ documentId, result: reply }];
      },
    },
    webNavigation: {
      getAllFrames: async () => [
        { frameId: 0, parentFrameId: -1 },
        ...frames.map(({ frameId, documentId, parent = 0 }) => ({ frameId, documentId, parentFrameId: parent })),
      ],
    },
  };
}

function maskOf(api, maskRefs) {
  const frame = { currentDocument: 'main', currentOrigin: 'https://fixture.test' };
  return maskCapture(api, { tabId: 1, maskRefs }, frame)('start');
}

const page = (rects, frames) => ({ rects, width: 100, height: 80, ...(frames && { frames }) });
const owner = (index, at, whole = [index * 10, 0, 8, 8]) => ({ index, whole: [whole], origin: at });
const child = (index, rects, frames) => ({ index, rects, width: 40, height: 40, ...(frames && { frames }) });

test('a screenshot covers the secrets inside each frame, placed over that frame', async () => {
  const api = framedApi(page([[1, 1, 2, 2]], [owner(0, [10, 20]), owner(1, [50, 50]), owner(2, null)]), [
    {
      frameId: 5,
      reply: child(
        0,
        [
          [1, 2, 3, 4],
          [85, 0, 20, 10],
          [0, 70, 5, 5],
        ],
        [owner(0, [4, 4])],
      ),
    },
    { frameId: 6, parent: 5, reply: child(0, [[1, 1, 2, 2]]) },
    { frameId: 7, reply: child(1, []) },
    { frameId: 8, reply: child(2, [[0, 0, 1, 1]]) },
  ]);
  const mask = await maskOf(api);
  assert.deepEqual(mask.rects, [
    [1, 1, 2, 2],
    [11, 22, 3, 4],
    [95, 20, 5, 10],
    [15, 25, 2, 2],
    [20, 0, 8, 8],
  ]);
  assert.equal(mask.frames, undefined);
  assert.deepEqual(api.calls[1], { kind: 'mask', origin: 'null', inFrame: true });
});

test('explicit frame masks go to exact documents and unread refs prevent capture', async () => {
  const top = page([[1, 1, 2, 2]], [owner(0, [10, 20])]);
  const target = { frameId: 5, documentId: 'shared-child', reply: child(0, [[1, 2, 3, 4]]) };
  const refs = new Map([
    ['main', new Set(['main-ref'])],
    ['shared-child', new Set(['frame-ref'])],
  ]);
  const api = framedApi(top, [target]);
  assert.deepEqual((await maskOf(api, refs)).rects, [
    [1, 1, 2, 2],
    [11, 22, 3, 4],
  ]);
  assert.deepEqual(
    api.calls.map(({ maskRefs }) => maskRefs),
    [['main-ref'], ['frame-ref']],
  );
  for (const frame of [
    { ...target, documentId: 'new-document' },
    { ...target, reply: { error: 'The reference expired.' } },
  ]) {
    await assert.rejects(maskOf(framedApi(top, [frame]), refs), /mask reference.*fresh snapshot/i);
  }
});

test('a full page places a frame mask anywhere in the document', async () => {
  const top = { ...page([], [owner(0, [10, 500])]), documentSize: { width: 100, height: 900 } };
  const mask = await maskOf(framedApi(top, [{ frameId: 5, reply: child(0, [[1, 2, 3, 4]]) }]));
  assert.deepEqual(mask.rects, [[11, 502, 3, 4]]);
});

test('a frame that no document was matched to stays visible only if the spare documents hide nothing', async () => {
  const top = page([], [owner(-1, [0, 0])]);
  const covered = [[-10, 0, 8, 8]];
  const rects = async (...frames) => (await maskOf(framedApi(top, frames))).rects;
  assert.deepEqual(await rects({ frameId: 5, reply: child(-1, []) }), []);
  assert.deepEqual(await rects({ frameId: 5, reply: child(-1, [[0, 0, 1, 1]]) }), covered);
  assert.deepEqual(await rects({ frameId: 5, reply: new Error('Cannot access a data: URL') }), covered);
  assert.deepEqual(
    await rects({ frameId: 5, reply: { error: 'Too many visible regions to mask reliably.' } }),
    covered,
  );
  assert.deepEqual(await rects({ frameId: 5, reply: undefined }), covered);
  assert.deepEqual(await rects(), covered);
});
