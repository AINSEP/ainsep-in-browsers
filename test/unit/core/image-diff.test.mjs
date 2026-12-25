import assert from 'node:assert/strict';
import test from 'node:test';
import { changedTiles, comparePixels } from '../../../src/core/image-diff.js';

test('comparison counts largest RGBA component changes and combines overlapping ignored rectangles', () => {
  const first = Uint8Array.from([20, 10, 10, 255, 0, 0, 0, 255, 0, 0, 0, 255, 8, 8, 8, 255]);
  const second = Uint8Array.from([20, 12, 10, 255, 0, 0, 0, 220, 255, 0, 0, 255, 8, 8, 8, 255]);
  const ignore = [
    { x: 0, y: 1, width: 1, height: 1 },
    { x: -1, y: 1, width: 2, height: 2 },
  ];
  const marks = [];
  const stats = comparePixels(first, second, {
    width: 2,
    height: 2,
    threshold: 2,
    ignore,
    mark: (x, y) => marks.push([x, y]),
  });
  assert.deepEqual(stats, {
    equal: false,
    comparedPixels: 3,
    differentPixels: 1,
    differentRatio: 1 / 3,
    bounds: { x: 1, y: 0, width: 1, height: 1 },
  });
  assert.deepEqual(marks, [[1, 0]]);
});

test('identical or entirely ignored images report equality and invalid buffers are rejected', () => {
  const rgba = new Uint8Array(4);
  const size = { width: 1, height: 1 };
  assert.deepEqual(comparePixels(rgba, rgba, size), {
    equal: true,
    comparedPixels: 1,
    differentPixels: 0,
    differentRatio: 0,
  });
  assert.deepEqual(comparePixels(rgba, rgba, { ...size, ignore: [{ x: 0, y: 0, ...size }] }), {
    equal: true,
    comparedPixels: 0,
    differentPixels: 0,
    differentRatio: 0,
  });
  assert.throws(() => comparePixels(rgba, new Uint8Array(), size), /pixel buffers/);
});

test('adjacent changed tiles group while diagonally separated tiles stay distinct', () => {
  const tiles = changedTiles({ width: 61, height: 37 });
  for (const point of [
    [0, 0],
    [17, 0],
    [17, 25],
    [60, 36],
  ])
    tiles.mark(...point);
  assert.deepEqual(tiles.regions(), [
    { x: 0, y: 0, width: 32, height: 32 },
    { x: 48, y: 32, width: 13, height: 5 },
  ]);
});

test('an ignored rectangle wholly outside the image excludes no pixels', () => {
  const rgba = new Uint8Array(4);
  const compared = comparePixels(rgba, rgba, { width: 1, height: 1, ignore: [{ x: 5, y: 0, width: 1, height: 1 }] });
  assert.equal(compared.comparedPixels, 1);
});
