import { changedTiles, comparePixels } from '../core/image-diff.js';
import { maxImageBytes } from '../protocol/tools.js';
import { encodeCapturePreview } from './capture.js';

function sameSize(first, second) {
  return first.width === second.width && first.height === second.height;
}

function dimensions({ width, height }) {
  return { width, height };
}

function pixels(canvas) {
  return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
}

async function decode({ bytes, mimeType }) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    return canvas;
  } finally {
    bitmap.close();
  }
}

function markPixel(image, offset) {
  // Opaque red marks changed pixels while leaving the rest of the masked image intact.
  image.data.set([255, 0, 0, 255], offset);
}

async function diffBytes(image, budget) {
  const canvas = new OffscreenCanvas(image.width, image.height);
  canvas.getContext('2d').putImageData(image, 0, 0);
  const type = 'image/png';
  const blob = await canvas.convertToBlob({ type });
  if (blob.type !== type) throw new Error('The browser did not encode the PNG difference image.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const preview = await encodeCapturePreview(canvas, { mimeType: type, imageBytes: budget });
  return { bytes, preview };
}

export async function compareScreenshotFiles({ baseline, actual, threshold, ignore, diffImage }) {
  const [first, second] = await Promise.all([decode(baseline), decode(actual)]);
  if (!sameSize(first, second)) return { comparable: false, baseline: dimensions(first), actual: dimensions(second) };
  const { width, height } = first;
  const after = pixels(second);
  const mark = diffImage ? (_x, _y, offset) => markPixel(after, offset) : undefined;
  const stats = comparePixels(pixels(first).data, after.data, {
    width,
    height,
    threshold,
    ignore: [...baseline.masks, ...actual.masks, ...ignore],
    mark,
  });
  const diff = diffImage ? await diffBytes(after, maxImageBytes) : undefined;
  return { comparable: true, width, height, ...stats, ...(diff && { diff }) };
}

/** Scales a stored picture down until one reply can hold it. */
export async function fitImageFile({ bytes, mimeType }, imageBytes) {
  const canvas = await decode({ bytes, mimeType });
  return encodeCapturePreview(canvas, { mimeType, imageBytes });
}

function cssRectangle(region, geometry) {
  const { area, width, height } = geometry;
  const x = area.width / width;
  const y = area.height / height;
  return { x: area.x + region.x * x, y: area.y + region.y * y, width: region.width * x, height: region.height * y };
}

function outline(current, regions) {
  const canvas = new OffscreenCanvas(current.width, current.height);
  const context = canvas.getContext('2d');
  context.drawImage(current, 0, 0);
  // An opaque magenta stroke remains visible against pale or dark page content without hiding the changed area.
  context.strokeStyle = '#e40052';
  context.lineWidth = 2;
  for (const { x, y, width, height } of regions) context.strokeRect(x, y, width, height);
  return canvas;
}

export async function compareScreenshotView({ previous, current, imageBytes, mimeType, fullPage }) {
  const { canvas, geometry } = current;
  const { width, height } = canvas;
  const tiles = changedTiles({ width, height });
  // Small channel variations are common at glyph and compressed edges between two captures.
  const threshold = 8;
  const stats = comparePixels(pixels(previous.canvas).data, pixels(canvas).data, {
    width,
    height,
    threshold,
    ignore: [...previous.masks, ...current.masks],
    mark: tiles.mark,
  });
  const regions = tiles.regions();
  const changes = {
    compared: true,
    changed: !stats.equal,
    regions: regions.map((region) => cssRectangle(region, geometry)),
    coordinateSpace: fullPage ? 'document-css' : 'viewport-css',
  };
  if (!regions.length) return { changes };
  const image = await encodeCapturePreview(outline(canvas, regions), { mimeType, imageBytes });
  return { changes, image };
}
