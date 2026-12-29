import { operateOnDocument } from '../core/page/page.js';

// The page-side mask probe and the image pipeline that Chrome and Firefox share. Each browser supplies only the
// step that turns a page rectangle into pixels.

async function maskRegions(api, { tabId, documentId }, options) {
  const [capture] = await api.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func: operateOnDocument,
    args: [{ kind: 'mask', ...options }],
  });
  if (capture?.documentId !== documentId || !capture.result) throw new Error('The page changed before capture.');
  if (capture.result.error) throw new Error(capture.result.error);
  return capture.result;
}

async function maskDocument(api, target, { pending, ...options }) {
  const refs = pending.get(target.documentId);
  const mask = await maskRegions(api, target, { ...options, ...(refs && { maskRefs: [...refs] }) });
  pending.delete(target.documentId);
  return mask;
}

// Each capture probe must resolve every requested ref before its pixels can be returned.
async function maskPage(api, target, { maskRefs, ...options }) {
  const pending = new Map(maskRefs);
  const mask = await maskDocument(api, target, { ...options, pending });
  const result = mask.frames ? await maskDescendants(api, target.tabId, { mask, pending }) : mask;
  if (pending.size) throw new Error('A screenshot mask reference is no longer readable. Take a fresh snapshot.');
  return result;
}

async function maskDescendants(api, tabId, { mask, pending }) {
  const tree = await api.webNavigation.getAllFrames({ tabId });
  return addFrameMasks(api, { tabId, frameId: 0, tree, pending }, mask);
}

async function addFrameMasks(api, { tabId, frameId, tree, pending }, { frames: owners, ...mask }) {
  if (!owners) return mask;
  const children = tree.filter((frame) => frame.parentFrameId === frameId);
  const inner = await Promise.all(children.map((child) => maskFrame(api, child, { tabId, tree, pending })));
  return { ...mask, rects: [...mask.rects, ...frameMasks(owners, inner, mask)] };
}

// Answers undefined for a document that the browser does not let an extension probe, such as a data: frame.
async function maskFrame(api, { frameId, documentId }, { tabId, tree, pending }) {
  try {
    const mask = pending.has(documentId)
      ? await maskDocument(api, { tabId, documentId }, { origin: 'null', inFrame: true, pending })
      : await maskFrameById(api, { tabId, frameId });
    if (!mask || mask.error) return undefined;
    return await addFrameMasks(api, { tabId, frameId, tree, pending }, mask);
  } catch {
    return undefined;
  }
}

async function maskFrameById(api, { tabId, frameId }) {
  const [reply] = await api.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    func: operateOnDocument,
    args: [{ kind: 'mask', origin: 'null', inFrame: true }],
  });
  return reply?.result;
}

// Places the masks of each frame's document over that frame. A document that matched no frame element, such as one in
// a shadow tree, belongs to one of the unmatched elements, so those stay visible only if no such document hides
// anything.
function frameMasks(owners, documents, bounds) {
  const found = new Map(documents.filter((entry) => entry?.index >= 0).map((entry) => [entry.index, entry]));
  const unmatched = owners.filter((owner) => !found.has(owner.index));
  const placed = owners.filter((owner) => found.has(owner.index));
  const claimed = new Set(placed.map((owner) => found.get(owner.index)));
  const spare = documents.filter((entry) => !claimed.has(entry));
  const clean = spare.length >= unmatched.length && spare.every((entry) => entry && !entry.rects.length);
  return [
    ...placed.flatMap((owner) => placedMasks(owner, found.get(owner.index).rects, bounds)),
    ...(clean ? [] : unmatched.flatMap((owner) => owner.whole)),
  ];
}

function placedMasks({ origin, whole }, rects, { width, height, documentSize }) {
  if (!rects.length) return [];
  if (!origin) return whole;
  const limit = documentSize ?? { width, height };
  return rects.flatMap(([x, y, across, down]) => {
    const left = Math.max(0, origin[0] + x);
    const top = Math.max(0, origin[1] + y);
    const right = Math.min(limit.width, origin[0] + x + across);
    const bottom = Math.min(limit.height, origin[1] + y + down);
    return right > left && bottom > top ? [[left, top, right - left, bottom - top]] : [];
  });
}

// Model providers reject an image with a longer side.
const maxFullPageImageDimension = 8000;
// Output pixels of padding around each mask cover antialiased field edges.
const maskPadding = 4;
// Model providers reject a longer side once a conversation holds many images.
export const maxViewportImageDimension = 2000;
// Base64 needs four characters for every three bytes.
const base64Size = (bytes) => 4 * Math.ceil(bytes / 3);

export function fullPageClip({ documentSize, x, y, width, height, pixelRatio }, captureScale) {
  const pageWidth = documentSize?.width;
  const pageHeight = documentSize?.height;
  if (!fitsDocument({ x, y, width, height }, pageWidth, pageHeight) || !(pixelRatio > 0)) {
    throw new Error('This document has unsupported geometry for full-page capture. Try a viewport screenshot.');
  }
  return {
    x: 0,
    y: 0,
    width: pageWidth,
    height: pageHeight,
    scale: pageCaptureScale({ pageWidth, pageHeight, pixelRatio }, captureScale),
  };
}

function pageCaptureScale({ pageWidth, pageHeight, pixelRatio }, captureScale) {
  if (captureScale === 'device') return 1;
  if (captureScale === 'css') return Math.min(1, 1 / pixelRatio);
  return Math.min(1, maxFullPageImageDimension / (Math.max(pageWidth, pageHeight) * pixelRatio));
}

function fitsDocument({ x, y, width, height }, pageWidth, pageHeight) {
  return (
    [pageWidth, pageHeight].every(Number.isSafeInteger) &&
    [x, y].every(Number.isFinite) &&
    // At a browser zoom, the viewport has a fractional size and the document size is rounded to whole pixels.
    !(x < 0 || y < 0 || x + width >= pageWidth + 1 || y + height >= pageHeight + 1)
  );
}

// A browser cannot render a much larger rectangle in one piece, so a larger page is captured in tiles.
const maxTileSide = 4096;
// The largest canvas the browsers can create.
const maxCanvasSide = 32_767;
const maxCanvasPixels = 268_435_456;

function tileClips({ x, y, width, height, scale }, side) {
  const tiles = [];
  for (let top = 0; top < height; top += side) {
    for (let left = 0; left < width; left += side) {
      const size = { width: Math.min(side, width - left), height: Math.min(side, height - top) };
      tiles.push({ x: x + left, y: y + top, ...size, scale });
    }
  }
  return tiles;
}

/**
 * Captures a whole document and joins its tiles into one bitmap. density is the output pixels for each CSS pixel.
 * @param {(tile: {x: number, y: number, width: number, height: number, scale: number}) => Promise<ImageBitmap>} capture
 */
export async function stitchCapture(clip, density, capture) {
  const width = Math.round(clip.width * density);
  const height = Math.round(clip.height * density);
  const tiles = tileClips(clip, Math.floor(maxTileSide / Math.max(1, density)));
  if (tiles.length === 1) return capture(tiles[0]);
  if (Math.max(width, height) > maxCanvasSide || width * height > maxCanvasPixels) {
    throw new Error('This page is larger than a browser canvas at this scale. Use scale fit.');
  }
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  for (const tile of tiles) {
    const bitmap = await capture(tile);
    const [left, top] = [(tile.x - clip.x) * density, (tile.y - clip.y) * density];
    context.drawImage(bitmap, left, top, tile.width * density, tile.height * density);
    bitmap.close();
  }
  return createImageBitmap(canvas);
}

// Browsers limit layout coordinates to signed 16-bit values.
const maxRegionCoordinate = 32767;
const maxRegionSize = 32768;

function inBounds(value, min, max) {
  return value >= min && value <= max;
}

export function validateRegion(region) {
  if (region === undefined) return;
  const { x, y, width, height } = region ?? {};
  if (
    ![x, y, width, height].every(Number.isInteger) ||
    !inBounds(x, 0, maxRegionCoordinate) ||
    !inBounds(y, 0, maxRegionCoordinate) ||
    !inBounds(width, 1, maxRegionSize) ||
    !inBounds(height, 1, maxRegionSize)
  ) {
    throw new Error(
      'Use nonnegative integer viewport CSS coordinates and positive integer dimensions for the screenshot region.',
    );
  }
  return { x, y, width, height };
}

export function visibleRegion(region, viewport) {
  if (!region) return;
  const { x, y, width, height } = region;
  if (x >= viewport.width || y >= viewport.height)
    throw new Error('The screenshot region starts outside the visible viewport.');
  return { x, y, width: Math.min(width, viewport.width - x), height: Math.min(height, viewport.height - y) };
}

function cropPixels(region, canvas, { xScale, yScale }) {
  const left = Math.min(canvas.width - 1, Math.floor(region.x * xScale));
  const top = Math.min(canvas.height - 1, Math.floor(region.y * yScale));
  const right = Math.min(canvas.width, Math.ceil((region.x + region.width) * xScale));
  const bottom = Math.min(canvas.height, Math.ceil((region.y + region.height) * yScale));
  return { left, top, right, bottom };
}

function overlapsCanvas({ left, top, right, bottom }, canvas) {
  return left < canvas.width && top < canvas.height && right > 0 && bottom > 0;
}

// The bitmap pixels to keep: the whole capture, or the clamped region cropped before any downscaling.
function sourcePixels(bitmap, clip, clipped) {
  const density = { xScale: bitmap.width / clip.width, yScale: bitmap.height / clip.height };
  const pixels = clipped
    ? cropPixels(clipped, bitmap, density)
    : { left: 0, top: 0, right: bitmap.width, bottom: bitmap.height };
  return { ...density, ...pixels, width: pixels.right - pixels.left, height: pixels.bottom - pixels.top };
}

function paintMasks(context, { rects, source, canvas, clipped }) {
  const xRatio = canvas.width / source.width;
  const yRatio = canvas.height / source.height;
  const xScale = source.xScale * xRatio;
  const yScale = source.yScale * yRatio;
  const xShift = source.left * xRatio;
  const yShift = source.top * yRatio;
  const maskRects = [];
  context.fillStyle = '#14201e';
  for (const [x, y, width, height] of rects) {
    const left = Math.floor(x * xScale - xShift) - maskPadding;
    const top = Math.floor(y * yScale - yShift) - maskPadding;
    const right = Math.ceil((x + width) * xScale - xShift) + maskPadding;
    const bottom = Math.ceil((y + height) * yScale - yShift) + maskPadding;
    if (clipped && !overlapsCanvas({ left, top, right, bottom }, canvas)) continue;
    context.fillRect(left, top, right - left, bottom - top);
    maskRects.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  return maskRects;
}

function outputDimensions(source, { before, clip, clipped, fullPage, settings }) {
  if (settings?.scale === 'css' || settings?.scale === 'device') {
    const geometry = clipped ?? clip;
    const ratio = settings.scale === 'css' ? 1 : before.pixelRatio;
    return { width: Math.ceil(geometry.width * ratio), height: Math.ceil(geometry.height * ratio) };
  }
  // Crop before fitting, so a small region keeps its available source resolution.
  const maxDimension = fullPage ? maxFullPageImageDimension : maxViewportImageDimension;
  const scale = Math.min(1, maxDimension / Math.max(source.width, source.height));
  return { width: Math.ceil(source.width * scale), height: Math.ceil(source.height * scale) };
}

function drawMaskedCapture(bitmap, options) {
  const { clip, clipped, before } = options;
  const source = sourcePixels(bitmap, clip, clipped);
  const { width, height } = outputDimensions(source, options);
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, source.left, source.top, source.width, source.height, 0, 0, width, height);
  const maskRects = paintMasks(context, { rects: before.rects, source, canvas, clipped });
  return { canvas, maskRects, regionsMasked: maskRects.length };
}

export function hasExplicitEncoding(settings) {
  return Boolean(settings && (settings.format || settings.quality !== undefined || settings.scale));
}

function encodeImageBytes(masked) {
  let encoded = '';
  // Spread arguments stay well under the engine's argument limit in 8 KiB slices.
  for (let index = 0; index < masked.length; index += 8192) {
    encoded += String.fromCharCode(...masked.subarray(index, index + 8192));
  }
  return encoded;
}

// JPEG qualities and shrink steps that bring a busy page under the image budget in a few passes.
const firstQuality = 0.58;
const retryQuality = 0.48;
const maxShrinkRatio = 0.82;
const shrinkMargin = 0.95;
// Each attempt removes at least a third of the pixels, so this many reaches the smallest budget from any canvas.
const maxShrinkAttempts = 30;

async function encodeCanvas(canvas, type, quality) {
  const blob = await canvas.convertToBlob({ type, ...(type !== 'image/png' && { quality }) });
  if (blob.type !== type) throw new Error(`The browser did not encode the requested ${type} image.`);
  return blob;
}

function smallerCanvas(canvas, ratio) {
  const smaller = new OffscreenCanvas(
    Math.max(1, Math.floor(canvas.width * ratio)),
    Math.max(1, Math.floor(canvas.height * ratio)),
  );
  smaller.getContext('2d').drawImage(canvas, 0, 0, smaller.width, smaller.height);
  return smaller;
}

async function shrinkToBudget(canvas, { imageBytes, verify, mimeType, original }) {
  let blob = original;
  for (let attempt = 0; base64Size(blob.size) > imageBytes && attempt < maxShrinkAttempts; attempt++) {
    verify();
    const ratio = Math.min(maxShrinkRatio, Math.sqrt(imageBytes / base64Size(blob.size)) * shrinkMargin);
    canvas = smallerCanvas(canvas, ratio);
    blob = await encodeCanvas(canvas, mimeType, retryQuality);
  }
  if (base64Size(blob.size) > imageBytes) throw new Error('The masked image exceeds the tool size limit.');
  return { canvas, blob };
}

export async function encodeCapturePreview(canvas, { mimeType, imageBytes, verify = () => {} }) {
  const original = await encodeCanvas(canvas, mimeType, firstQuality);
  const fitted = await shrinkToBudget(canvas, { mimeType, imageBytes, original, verify });
  const data = btoa(encodeImageBytes(new Uint8Array(await fitted.blob.arrayBuffer())));
  return { width: fitted.canvas.width, height: fitted.canvas.height, mimeType, data };
}

function scaledMasks(rects, from, to) {
  return rects.map(({ x, y, width, height }) => ({
    x: (x * to.width) / from.width,
    y: (y * to.height) / from.height,
    width: (width * to.width) / from.width,
    height: (height * to.height) / from.height,
  }));
}

function capturedPixels(drawn, { before, clipped, clip, settings }) {
  if (!settings?.compare) return undefined;
  return {
    canvas: drawn.canvas,
    masks: drawn.maskRects,
    geometry: {
      x: before.x,
      y: before.y,
      viewportWidth: before.width,
      viewportHeight: before.height,
      pixelRatio: before.pixelRatio,
      area: clipped ?? { x: 0, y: 0, width: clip.width, height: clip.height },
      width: drawn.canvas.width,
      height: drawn.canvas.height,
    },
  };
}

async function retainedCapture(drawn, { original, fitted, settings }) {
  const explicit = hasExplicitEncoding(settings);
  if (!settings?.retain && !(explicit && fitted.blob !== original)) return;
  const { canvas, blob } = explicit ? { canvas: drawn.canvas, blob: original } : fitted;
  return {
    width: canvas.width,
    height: canvas.height,
    bytes: new Uint8Array(await blob.arrayBuffer()),
    masks: scaledMasks(drawn.maskRects, drawn.canvas, canvas),
  };
}

async function encodeMaskedCapture(drawn, options) {
  const { imageBytes, verify, settings } = options;
  const mimeType = 'image/' + (settings?.format ?? 'jpeg');
  // The tool’s integer quality is expressed as a percentage, unlike convertToBlob’s fraction.
  const quality = settings?.quality === undefined ? firstQuality : settings.quality / 100;
  const original = await encodeCanvas(drawn.canvas, mimeType, quality);
  const fitted = await shrinkToBudget(drawn.canvas, { imageBytes, verify, mimeType, original });
  const encoded = encodeImageBytes(new Uint8Array(await fitted.blob.arrayBuffer()));
  const retained = await retainedCapture(drawn, { original, fitted, settings });
  verify();
  return { canvas: fitted.canvas, encoded, mimeType, retained, settings };
}

// Masks, scales and encodes a captured bitmap whose pixels cover clip. The bitmap is closed afterwards.
// A bitmap holds graphics memory until it is closed, so a check that fails after the capture must release it.
export async function closingOnFailure(bitmap, work) {
  try {
    return await work();
  } catch (error) {
    bitmap.close();
    throw error;
  }
}

export async function renderCapture(bitmap, options) {
  try {
    const drawn = drawMaskedCapture(bitmap, options);
    options.verify();
    const encoded = await encodeMaskedCapture(drawn, options);
    return { ...encoded, regionsMasked: drawn.regionsMasked, pixels: capturedPixels(drawn, options) };
  } finally {
    bitmap.close();
  }
}

export function captureViewport(before) {
  const viewport = { width: before.width, height: before.height };
  if (Object.values(viewport).some((size) => !Number.isFinite(size) || size <= 0)) {
    throw new Error('There is no visible viewport to capture.');
  }
  return viewport;
}

export function verifyCaptureGeometry(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    const error = new Error('The page shifted during capture. Try again when it settles.');
    error.name = 'CaptureGeometryChanged';
    throw error;
  }
}

/** @param {{canvas: OffscreenCanvas, regionsMasked: number, encoded: string, mimeType: string, viewport: object, clipped: object, pointer?: object, retained?: object, settings?: {scale?: number | string}, pixels?: object}} rendered */
export function captureImage(
  { canvas, regionsMasked, encoded, mimeType, viewport, clipped, pointer, retained, settings, pixels },
  { fullPage, before, initialPicture, finalPicture },
) {
  return {
    mimeType,
    data: btoa(encoded),
    width: canvas.width,
    height: canvas.height,
    regionsMasked,
    viewport,
    ...(settings && { scale: settings.scale ?? 'fit', pixelRatio: before.pixelRatio }),
    ...(retained && { retained }),
    ...(pixels && { pixels }),
    ...(clipped && { region: clipped }),
    ...(pointer && { pointer }),
    ...capturePageDetails(before, { fullPage, initialPicture, finalPicture }),
  };
}

function capturePageDetails(before, { fullPage, initialPicture, finalPicture }) {
  return {
    ...(fullPage && { documentSize: before.documentSize, scroll: { x: before.x, y: before.y } }),
    ...(!fullPage && initialPicture?.ready && finalPicture?.ready && { pointerReady: true }),
    ...(before.target && { target: before.target }),
    ...(before.warning && { warning: before.warning }),
  };
}

export function maskCapture(
  api,
  { tabId, pictureId, elementRef, maskRefs },
  { currentDocument, captureId, currentOrigin },
) {
  return (phase) =>
    maskPage(
      api,
      { tabId, documentId: currentDocument },
      {
        origin: currentOrigin,
        pictureId,
        elementRef,
        maskRefs,
        ...(captureId && { fullPage: { id: captureId, phase } }),
      },
    );
}

// Runs one capture of the shared document and fails it if the main frame commits another document meanwhile.
export function bindCaptureFrame(
  api,
  /** @type {{tabId: number, documentId: string, origin: string, fullPage: boolean, signal?: AbortSignal, checkLease?: () => void}} */ {
    tabId,
    documentId,
    origin,
    fullPage,
    signal,
    checkLease,
  },
  capture,
) {
  // A recording that follows the tab passes the next document and its site.
  return async function frame(currentDocument = documentId, readPointer, currentOrigin = origin) {
    let replaced = false;
    const captureId = fullPage ? crypto.randomUUID() : undefined;
    function onCommitted(details) {
      if (details.tabId === tabId && details.frameId === 0 && details.documentId !== currentDocument) replaced = true;
    }
    function verify() {
      signal?.throwIfAborted();
      if (replaced) throw new Error('The shared page changed during capture.');
      checkLease?.();
    }
    api.webNavigation.onCommitted.addListener(onCommitted);
    let image;
    try {
      image = await capture({ currentDocument, currentOrigin, verify, readPointer, captureId });
    } finally {
      if (captureId)
        await maskRegions(
          api,
          { tabId, documentId: currentDocument },
          { origin: currentOrigin, fullPage: { id: captureId, phase: 'cancel' } },
        ).catch(() => {});
      api.webNavigation.onCommitted.removeListener(onCommitted);
    }
    verify();
    return image;
  };
}

// Takes one screenshot through a capture session and, for a full page, confirms the scroll position held.
export async function captureOnce(api, target, openCapture) {
  const { tabId, documentId, origin, fullPage, signal } = target;
  const scrollPosition = () => maskRegions(api, { tabId, documentId }, { origin, fullPage: { phase: 'position' } });
  signal?.throwIfAborted();
  const initial = fullPage && (await scrollPosition());
  const session = await openCapture(api, target);
  let image;
  try {
    image = await session.frame();
  } finally {
    await session.close();
  }
  signal?.throwIfAborted();
  if (fullPage) {
    const final = await scrollPosition();
    signal?.throwIfAborted();
    if ([image.scroll, final].some(({ x, y }) => x !== initial.x || y !== initial.y)) {
      throw new Error('The scroll position changed during full-page capture. Try again when it settles.');
    }
  }
  return image;
}
