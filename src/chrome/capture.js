import { operateOnDocument } from '../core/page/page.js';
import { maxImageBytes } from '../protocol/tools.js';
import { acquireDebugger } from './debugger-lease.js';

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

function fullPageClip({ documentSize, x, y, width, height, pixelRatio }) {
  const pageWidth = documentSize?.width;
  const pageHeight = documentSize?.height;
  if (!fitsDocument({ x, y, width, height }, pageWidth, pageHeight)
    || !Number.isFinite(pixelRatio) || pixelRatio <= 0 || pixelRatio > 4) {
    throw new Error('This document is too large or has unsupported geometry for full-page capture. Try a viewport screenshot.');
  }
  return { x: 0, y: 0, width: pageWidth, height: pageHeight,
    scale: Math.min(1, maxFullPageImageDimension / (Math.max(pageWidth, pageHeight) * pixelRatio)) };
}

function fitsDocument({ x, y, width, height }, pageWidth, pageHeight) {
  return [pageWidth, pageHeight].every(Number.isSafeInteger) && [x, y].every(Number.isFinite)
    && !(x < 0 || y < 0 || x + width > pageWidth || y + height > pageHeight
      || pageWidth > 4096 || pageHeight > 12_000 || pageWidth * pageHeight > 24_000_000);
}

async function verifyFullPageLayout(send, { documentSize, x, y, width, height }) {
  const { cssContentSize, cssLayoutViewport, cssVisualViewport } = await send('Page.getLayoutMetrics');
  const matchesViewport = (viewport) => viewport?.pageX === x && viewport.pageY === y
    && viewport.clientWidth === width && viewport.clientHeight === height;
  if (!matchesContentSize(cssContentSize, documentSize) || !matchesViewport(cssLayoutViewport)
    || !matchesViewport(cssVisualViewport) || !isUnscaledViewport(cssVisualViewport)) {
    throw new Error('Chrome and the shared document reported different full-page geometry. Try a viewport screenshot.');
  }
}

function matchesContentSize(content, size) {
  return content?.x === 0 && content.y === 0 && content.width === size.width && content.height === size.height;
}

function isUnscaledViewport(viewport) {
  return viewport.offsetX === 0 && viewport.offsetY === 0 && viewport.scale === 1 && viewport.zoom === 1;
}

function inBounds(value, min, max) {
  return value >= min && value <= max;
}

function validateRegion(region) {
  if (region === undefined) return;
  const { x, y, width, height } = region ?? {};
  if (![x, y, width, height].every(Number.isInteger) || !inBounds(x, 0, 32767) || !inBounds(y, 0, 32767)
    || !inBounds(width, 1, 32768) || !inBounds(height, 1, 32768)) {
    throw new Error('Use nonnegative integer viewport CSS coordinates and positive integer dimensions for the screenshot region.');
  }
  return { x, y, width, height };
}

function visibleRegion(region, viewport) {
  if (!region) return;
  const { x, y, width, height } = region;
  if (x >= viewport.width || y >= viewport.height) throw new Error('The screenshot region starts outside the visible viewport.');
  return { x, y, width: Math.min(width, viewport.width - x), height: Math.min(height, viewport.height - y) };
}

function cropPixels(region, canvas, { xScale, yScale }) {
  const left = Math.min(canvas.width - 1, Math.floor(region.x * xScale));
  const top = Math.min(canvas.height - 1, Math.floor(region.y * yScale));
  const right = Math.min(canvas.width, Math.ceil((region.x + region.width) * xScale));
  const bottom = Math.min(canvas.height, Math.ceil((region.y + region.height) * yScale));
  return { left, top, right, bottom };
}

function visiblePointer(pointer, bounds) {
  const result = {};
  for (const kind of ['position', 'click']) {
    const sample = pointer?.[kind];
    if (!sample || !(sample.x >= 0 && sample.x < 1 && sample.y >= 0 && sample.y < 1)) continue;
    const x = sample.x * bounds.width;
    const y = sample.y * bounds.height;
    if (bounds.rects.some(([left, top, width, height]) => x >= left - 8 && x <= left + width + 8 && y >= top - 8 && y <= top + height + 8)) continue;
    result[kind] = sample;
  }
  return result;
}

function verifyFullPageImage(bitmap, clip, pixelRatio) {
  if (['width', 'height'].some((axis) => Math.abs(bitmap[axis] - clip[axis] * clip.scale * pixelRatio) > 1)) {
    throw new Error('Chrome returned unexpected full-page image dimensions. Try a viewport screenshot.');
  }
}

function overlapsCrop({ left, top, right, bottom }, pixels) {
  return !pixels || (left < pixels.right && top < pixels.bottom && right > pixels.left && bottom > pixels.top);
}

function drawMaskedImage(bitmap, { fullPage, before, clip, clipped }) {
  if (fullPage) verifyFullPageImage(bitmap, clip, before.pixelRatio);
  const maxDimension = fullPage ? maxFullPageImageDimension : 900;
  const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
  let canvas = new OffscreenCanvas(Math.ceil(bitmap.width * scale), Math.ceil(bitmap.height * scale));
  const context = canvas.getContext('2d');
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const xScale = canvas.width / clip.width;
  const yScale = canvas.height / clip.height;
  const pixels = clipped && cropPixels(clipped, canvas, { xScale, yScale });
  let regionsMasked = 0;
  context.fillStyle = '#14201e';
  for (const [x, y, width, height] of before.rects) {
    const left = Math.floor(x * xScale) - 4;
    const top = Math.floor(y * yScale) - 4;
    const right = Math.ceil((x + width) * xScale) + 4;
    const bottom = Math.ceil((y + height) * yScale) + 4;
    context.fillRect(left, top, right - left, bottom - top);
    if (overlapsCrop({ left, top, right, bottom }, pixels)) regionsMasked++;
  }
  if (pixels) {
    const width = pixels.right - pixels.left;
    const height = pixels.bottom - pixels.top;
    const crop = new OffscreenCanvas(width, height);
    crop.getContext('2d').drawImage(canvas, pixels.left, pixels.top, width, height, 0, 0, width, height);
    canvas = crop;
  }
  return { canvas, regionsMasked };
}

function encodeImageBytes(masked) {
  let encoded = '';
  for (let index = 0; index < masked.length; index += 8192) {
    encoded += String.fromCharCode(...masked.subarray(index, index + 8192));
  }
  return encoded;
}

function captureViewport(before) {
  const viewport = { width: before.width, height: before.height };
  if (Object.values(viewport).some((size) => !Number.isFinite(size) || size <= 0)) {
    throw new Error('There is no visible viewport to capture.');
  }
  return viewport;
}

function verifyCaptureGeometry(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    const error = new Error('The page shifted during capture. Try again when it settles.');
    error.name = 'CaptureGeometryChanged';
    throw error;
  }
}

function screenshotClip(before, viewport, fullPage) {
  if (fullPage) return fullPageClip(before);
  return { x: before.x, y: before.y, ...viewport, scale: Math.min(1, 960 / Math.max(before.width, before.height)) };
}

function screenshotOptions(format, clip, fullPage) {
  return { format, ...(format === 'jpeg' && { quality: 68 }),
    fromSurface: true, captureBeyondViewport: Boolean(fullPage), clip };
}

function captureImage({ canvas, regionsMasked, encoded, viewport, clipped, pointer },
  { fullPage, before, initialPicture, finalPicture }) {
  return { mimeType: 'image/jpeg', data: btoa(encoded), width: canvas.width, height: canvas.height, regionsMasked,
    viewport, ...(fullPage && { documentSize: before.documentSize, scroll: { x: before.x, y: before.y } }),
    ...(clipped && { region: clipped }), ...(pointer && { pointer }),
    ...(!fullPage && initialPicture?.ready && finalPicture?.ready && { pointerReady: true }),
    ...(before.target && { target: before.target }) };
}

function maskCapture(api, { tabId, origin, pictureId, elementRef }, { currentDocument, captureId }) {
  return (phase) => maskRegions(api, { tabId, documentId: currentDocument }, { origin, pictureId, elementRef,
    ...(captureId && { fullPage: { id: captureId, phase } }) });
}

async function captureFrame(api, target, frame) {
  const { fullPage, selection, imageBytes, send } = target;
  const { verify, readPointer } = frame;
  const mask = maskCapture(api, target, frame);
  verify();
  const { picture: initialPicture, ...before } = await mask('start');
  const viewport = captureViewport(before);
  const clipped = visibleRegion(before.selection ?? selection, viewport);
  const clip = screenshotClip(before, viewport, fullPage);
  if (fullPage) await verifyFullPageLayout(send, before);
  verify();
  const format = fullPage ? 'png' : 'jpeg';
  const { data } = await send('Page.captureScreenshot', screenshotOptions(format, clip, fullPage));
  verify();
  if (fullPage) await verifyFullPageLayout(send, before);
  const { picture: finalPicture, ...after } = await mask('finish');
  const pointer = readPointer ? visiblePointer(await readPointer(), after) : undefined;
  verify();
  verifyCaptureGeometry(before, after);
  const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: `image/${format}` }));
  try {
    let { canvas, regionsMasked } = drawMaskedImage(bitmap, { fullPage, before, clip, clipped });
    verify();
    let blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.58 });
    for (let attempt = 0; 4 * Math.ceil(blob.size / 3) > imageBytes && attempt < 6; attempt++) {
      verify();
      const ratio = Math.min(0.82, Math.sqrt(imageBytes / (4 * Math.ceil(blob.size / 3))) * 0.95);
      const smaller = new OffscreenCanvas(Math.max(1, Math.floor(canvas.width * ratio)), Math.max(1, Math.floor(canvas.height * ratio)));
      smaller.getContext('2d').drawImage(canvas, 0, 0, smaller.width, smaller.height);
      canvas = smaller;
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.48 });
    }
    if (4 * Math.ceil(blob.size / 3) > imageBytes) throw new Error('The masked image exceeds the tool size limit.');
    const masked = new Uint8Array(await blob.arrayBuffer());
    const encoded = encodeImageBytes(masked);
    verify();
    return captureImage({ canvas, regionsMasked, encoded, viewport, clipped, pointer },
      { fullPage, before, initialPicture, finalPicture });
  } finally {
    bitmap.close();
  }
}

function bindCaptureFrame(api, { tabId, documentId, origin, fullPage, signal, checkLease }, capture) {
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
      if (captureId) await maskRegions(api, { tabId, documentId: currentDocument },
        { origin, fullPage: { id: captureId, phase: 'cancel' } }).catch(() => {});
      api.webNavigation.onCommitted.removeListener(onCommitted);
    }
    verify();
    return image;
  };
}

export async function openTabCapture(api, { tabId, origin, documentId, signal, imageBytes = maxImageBytes, region, pictureId, elementRef, fullPage, session }) {
  signal?.throwIfAborted();
  const selection = validateRegion(region);
  const debuggerSession = session ?? await acquireDebugger(api, { tabId, signal, kind: 'operation' });
  const { send, check: checkLease } = debuggerSession;
  const close = session ? async () => {} : debuggerSession.close;

  const capture = (frame) => captureFrame(api, { tabId, origin, pictureId, elementRef, fullPage, selection, imageBytes, send }, frame);
  const frame = bindCaptureFrame(api, { tabId, documentId, origin, fullPage, signal, checkLease }, capture);

  try {
    // Chrome may resize the viewport when it shows the debugger banner.
    if (!session) await new Promise((resolve) => setTimeout(resolve, 200));
    signal?.throwIfAborted();
    checkLease?.();
    return { frame, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function captureTab(api, target) {
  const { tabId, documentId, origin, fullPage, signal } = target;
  const scrollPosition = () => maskRegions(api, { tabId, documentId }, { origin, fullPage: { phase: 'position' } });
  signal?.throwIfAborted();
  const initial = fullPage && await scrollPosition();
  const session = await openTabCapture(api, target);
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
