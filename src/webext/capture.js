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

const maxFullPageImageDimension = 2200;
// Output pixels of padding around each mask cover antialiased field edges.
const maskPadding = 4;
// A viewport image or region keeps at most 900 pixels on its long edge.
const maxViewportImageDimension = 900;
// Base64 needs four characters for every three bytes.
const base64Size = (bytes) => 4 * Math.ceil(bytes / 3);

export function fullPageClip({ documentSize, x, y, width, height, pixelRatio }) {
  const pageWidth = documentSize?.width;
  const pageHeight = documentSize?.height;
  // Device pixel ratios above 4 are outside the displays the capture budget is sized for.
  if (!fitsDocument({ x, y, width, height }, pageWidth, pageHeight) || !(pixelRatio > 0 && pixelRatio <= 4)) {
    throw new Error(
      'This document is too large or has unsupported geometry for full-page capture. Try a viewport screenshot.',
    );
  }
  return {
    x: 0,
    y: 0,
    width: pageWidth,
    height: pageHeight,
    scale: Math.min(1, maxFullPageImageDimension / (Math.max(pageWidth, pageHeight) * pixelRatio)),
  };
}

// The largest page either browser renders into one image without running out of graphics memory.
const maxPageWidth = 4096;
const maxPageHeight = 12_000;
const maxPageArea = 24_000_000;

function fitsDocument({ x, y, width, height }, pageWidth, pageHeight) {
  return (
    [pageWidth, pageHeight].every(Number.isSafeInteger) &&
    [x, y].every(Number.isFinite) &&
    // At a browser zoom, the viewport has a fractional size and the document size is rounded to whole pixels.
    !(x < 0 || y < 0 || x + width >= pageWidth + 1 || y + height >= pageHeight + 1) &&
    pageWidth <= maxPageWidth &&
    pageHeight <= maxPageHeight &&
    pageWidth * pageHeight <= maxPageArea
  );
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
  let regionsMasked = 0;
  context.fillStyle = '#14201e';
  for (const [x, y, width, height] of rects) {
    const left = Math.floor(x * xScale - xShift) - maskPadding;
    const top = Math.floor(y * yScale - yShift) - maskPadding;
    const right = Math.ceil((x + width) * xScale - xShift) + maskPadding;
    const bottom = Math.ceil((y + height) * yScale - yShift) + maskPadding;
    if (clipped && !overlapsCanvas({ left, top, right, bottom }, canvas)) continue;
    context.fillRect(left, top, right - left, bottom - top);
    regionsMasked++;
  }
  return regionsMasked;
}

function drawMaskedImage(bitmap, { fullPage, before, clip, clipped }) {
  // Cropping first lets a small region keep its native pixels instead of shrinking with the whole viewport.
  const maxDimension = fullPage ? maxFullPageImageDimension : maxViewportImageDimension;
  const source = sourcePixels(bitmap, clip, clipped);
  const scale = Math.min(1, maxDimension / Math.max(source.width, source.height));
  const canvas = new OffscreenCanvas(Math.ceil(source.width * scale), Math.ceil(source.height * scale));
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, source.left, source.top, source.width, source.height, 0, 0, canvas.width, canvas.height);
  const regionsMasked = paintMasks(context, { rects: before.rects, source, canvas, clipped });
  return { canvas, regionsMasked };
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
const maxShrinkAttempts = 6;

async function shrinkToBudget(canvas, { imageBytes, verify }) {
  let blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: firstQuality });
  for (let attempt = 0; base64Size(blob.size) > imageBytes && attempt < maxShrinkAttempts; attempt++) {
    verify();
    const ratio = Math.min(maxShrinkRatio, Math.sqrt(imageBytes / base64Size(blob.size)) * shrinkMargin);
    const smaller = new OffscreenCanvas(
      Math.max(1, Math.floor(canvas.width * ratio)),
      Math.max(1, Math.floor(canvas.height * ratio)),
    );
    smaller.getContext('2d').drawImage(canvas, 0, 0, smaller.width, smaller.height);
    canvas = smaller;
    blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: retryQuality });
  }
  if (base64Size(blob.size) > imageBytes) throw new Error('The masked image exceeds the tool size limit.');
  return { canvas, blob };
}

// Masks, scales and encodes a captured bitmap whose pixels cover clip. The bitmap is closed afterwards.
export async function renderCapture(
  bitmap,
  /** @type {{fullPage: boolean, before: object, clip: object, clipped: object, imageBytes: number, verify: Function, checkBitmap?: Function}} */ {
    fullPage,
    before,
    clip,
    clipped,
    imageBytes,
    verify,
    checkBitmap,
  },
) {
  try {
    checkBitmap?.(bitmap);
    const drawn = drawMaskedImage(bitmap, { fullPage, before, clip, clipped });
    verify();
    const { canvas, blob } = await shrinkToBudget(drawn.canvas, { imageBytes, verify });
    const encoded = encodeImageBytes(new Uint8Array(await blob.arrayBuffer()));
    verify();
    return { canvas, regionsMasked: drawn.regionsMasked, encoded };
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

/** @param {{canvas: OffscreenCanvas, regionsMasked: number, encoded: string, viewport: object, clipped: object, pointer?: object}} rendered */
export function captureImage(
  { canvas, regionsMasked, encoded, viewport, clipped, pointer },
  { fullPage, before, initialPicture, finalPicture },
) {
  return {
    mimeType: 'image/jpeg',
    data: btoa(encoded),
    width: canvas.width,
    height: canvas.height,
    regionsMasked,
    viewport,
    ...(fullPage && { documentSize: before.documentSize, scroll: { x: before.x, y: before.y } }),
    ...(clipped && { region: clipped }),
    ...(pointer && { pointer }),
    ...(!fullPage && initialPicture?.ready && finalPicture?.ready && { pointerReady: true }),
    ...(before.target && { target: before.target }),
  };
}

export function maskCapture(api, { tabId, origin, pictureId, elementRef }, { currentDocument, captureId }) {
  return (phase) =>
    maskRegions(
      api,
      { tabId, documentId: currentDocument },
      { origin, pictureId, elementRef, ...(captureId && { fullPage: { id: captureId, phase } }) },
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
  return async function frame(currentDocument = documentId, readPointer) {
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
      image = await capture({ currentDocument, verify, readPointer, captureId });
    } finally {
      if (captureId)
        await maskRegions(
          api,
          { tabId, documentId: currentDocument },
          { origin, fullPage: { id: captureId, phase: 'cancel' } },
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
