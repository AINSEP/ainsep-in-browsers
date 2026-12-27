import assert from 'node:assert/strict';
import test from 'node:test';
import { globals } from '../../fixtures/panel-dom.mjs';
import { compareScreenshotFiles, compareScreenshotView, fitImageFile } from '../../../src/webext/image-diff.js';

function graphics(t) {
  const outlines = [];
  const close = t.mock.fn();
  class Canvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4);
    }
    getContext() {
      return {
        drawImage: (source) => this.data.set(source.data),
        getImageData: () => ({ width: this.width, height: this.height, data: this.data.slice() }),
        putImageData: (image) => this.data.set(image.data),
        strokeRect: (...bounds) => outlines.push(bounds),
      };
    }
    async convertToBlob({ type }) {
      return new Blob([this.data], { type });
    }
  }
  globals(t, {
    OffscreenCanvas: Canvas,
    createImageBitmap: async (blob) => {
      const data = new Uint8ClampedArray(await blob.arrayBuffer());
      return { width: data.length / 4, height: 1, data, close };
    },
  });
  return { Canvas, outlines, close };
}

test('saved screenshot comparison decodes both files, preserves masks and makes a full PNG diff', async (t) => {
  const { close } = graphics(t);
  const file = (bytes, masks = []) => ({ bytes: Uint8Array.from(bytes), masks, mimeType: 'image/png' });
  const baseline = file([0, 0, 0, 255, 0, 0, 0, 255]);
  const actual = file([0, 0, 0, 128, 255, 0, 0, 255], [{ x: 1, y: 0, width: 1, height: 1 }]);
  const compared = await compareScreenshotFiles({ baseline, actual, ignore: [], threshold: 0, diffImage: true });
  assert.deepEqual([compared.comparedPixels, compared.differentPixels], [1, 1]);
  assert.equal(compared.diff.preview.mimeType, 'image/png');
  assert.deepEqual([...compared.diff.bytes], [255, 0, 0, 255, 255, 0, 0, 255]);
  assert.equal(close.mock.callCount(), 2);
  const other = await compareScreenshotFiles({ baseline, actual: file([0, 0, 0, 255]) });
  assert.deepEqual(other, { comparable: false, baseline: { width: 2, height: 1 }, actual: { width: 1, height: 1 } });
  const noImage = await compareScreenshotFiles({ baseline, actual, ignore: [], diffImage: false });
  assert.equal(noImage.diff, undefined);
});

test('view comparison draws an outline on a copy and maps its bounds to viewport CSS pixels', async (t) => {
  const { Canvas, outlines } = graphics(t);
  const before = new Canvas(16, 16);
  const after = new Canvas(16, 16);
  after.data[8] = 30;
  const geometry = { width: 16, height: 16, area: { x: 20, y: 30, width: 8, height: 8 } };
  const options = {
    previous: { canvas: before, masks: [] },
    current: { canvas: after, masks: [], geometry },
    imageBytes: 4000,
    mimeType: 'image/png',
  };
  const compared = await compareScreenshotView(options);
  assert.deepEqual(compared.changes, {
    compared: true,
    changed: true,
    regions: [{ x: 20, y: 30, width: 8, height: 8 }],
    coordinateSpace: 'viewport-css',
  });
  assert.deepEqual(outlines, [[0, 0, 16, 16]]);
  assert.equal(after.data[8], 30);
  const masked = await compareScreenshotView({
    ...options,
    fullPage: true,
    previous: { canvas: before, masks: [{ x: 2, y: 0, width: 1, height: 1 }] },
  });
  assert.deepEqual(masked, {
    changes: { compared: true, changed: false, regions: [], coordinateSpace: 'document-css' },
  });
});

test('a substituted difference encoder is rejected before returning a PNG receipt', async (t) => {
  const { Canvas } = graphics(t);
  Canvas.prototype.convertToBlob = async () => new Blob(['substitute'], { type: 'image/jpeg' });
  const file = { bytes: new Uint8Array(4), mimeType: 'image/png', masks: [] };
  await assert.rejects(
    compareScreenshotFiles({ baseline: file, actual: file, ignore: [], diffImage: true }),
    /did not encode the PNG/u,
  );
});

test('a saved picture is decoded and encoded again within the reply budget', async (t) => {
  const { close } = graphics(t);
  const bytes = Uint8Array.from([0, 0, 0, 255, 255, 0, 0, 255]);
  const picture = await fitImageFile({ bytes, mimeType: 'image/png' }, 4000);
  assert.equal(picture.mimeType, 'image/png');
  assert.deepEqual([picture.width, picture.height], [2, 1]);
  assert.deepEqual(Buffer.from(picture.data, 'base64'), Buffer.from(bytes));
  assert.equal(close.mock.callCount(), 1);
});
