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
  assert.equal(fullPageClip({ ...page, width: 1100.4 }).width, 1100, 'accept the fractional viewport of a zoomed page');
  assert.deepEqual(captureViewport({ width: 3, height: 4 }), { width: 3, height: 4 });
  assert.throws(() => captureViewport({ width: 0, height: 4 }), /no visible viewport/);
  verifyCaptureGeometry({ x: 1 }, { x: 1 });
  assert.throws(() => verifyCaptureGeometry({ x: 1 }, { x: 2 }), { name: 'CaptureGeometryChanged' });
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

test('the full-page renderer accepts its area, edge, and pixel-ratio boundaries', () => {
  for (const [width, height, pixelRatio, supported] of [
    [4096, 1, 1, true],
    [4097, 1, 1, false],
    [1, 12000, 1, true],
    [1, 12001, 1, false],
    [2000, 12000, 4, true],
    [2001, 12000, 4, false],
    [2200, 1, 1, true],
    [2200, 1, 0, false],
    [2200, 1, 4.01, false],
  ]) {
    const page = { documentSize: { width, height }, x: 0, y: 0, width, height, pixelRatio };
    if (supported) {
      assert.deepEqual(fullPageClip(page), {
        x: 0,
        y: 0,
        width,
        height,
        scale: Math.min(1, 2200 / (Math.max(width, height) * pixelRatio)),
      });
    } else assert.throws(() => fullPageClip(page), /unsupported geometry/);
  }
});

test('explicit full-page capture chooses CSS or device pixels and preserves the browser bounds', () => {
  const page = { documentSize: { width: 1000, height: 2000 }, x: 0, y: 0, width: 1000, height: 700, pixelRatio: 2 };
  assert.equal(fullPageClip(page, 'css').scale, 0.5);
  assert.equal(fullPageClip(page, 'device').scale, 1);
});
