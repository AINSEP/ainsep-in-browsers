import assert from 'node:assert/strict';
import test from 'node:test';
import {
  captureViewport,
  fullPageClip,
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
  const page = { documentSize: { width: 1100, height: 3000 }, x: 0, y: 0, width: 1100, height: 700, pixelRatio: 2 };
  assert.deepEqual(fullPageClip(page), { x: 0, y: 0, width: 1100, height: 3000, scale: 2200 / 6000 });
  assert.throws(() => fullPageClip({ ...page, pixelRatio: 5 }), /too large or has unsupported geometry/);
  assert.deepEqual(captureViewport({ width: 3, height: 4 }), { width: 3, height: 4 });
  assert.throws(() => captureViewport({ width: 0, height: 4 }), /no visible viewport/);
  verifyCaptureGeometry({ x: 1 }, { x: 1 });
  assert.throws(() => verifyCaptureGeometry({ x: 1 }, { x: 2 }), { name: 'CaptureGeometryChanged' });
});
