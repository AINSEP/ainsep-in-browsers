import { operateOnDocument } from './page.js';
import { maxImageBytes } from './tools.js';
import { acquireDebugger } from './debugger-lease.js';

async function maskRegions(api, tabId, documentId, origin, pictureId, elementRef) {
  const [capture] = await api.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func: operateOnDocument,
    args: [{ kind: 'mask', origin, pictureId, elementRef }],
  });
  if (capture?.documentId !== documentId || !capture.result) throw new Error('The page changed before capture.');
  if (capture.result.error) throw new Error(capture.result.error);
  return capture.result;
}

function validateRegion(region) {
  if (region === undefined) return;
  const { x, y, width, height } = region ?? {};
  if (![x, y, width, height].every(Number.isInteger) ||
      x < 0 || x > 32767 || y < 0 || y > 32767 ||
      width < 1 || width > 32768 || height < 1 || height > 32768) {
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

function cropPixels(region, canvas, xScale, yScale) {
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

export async function openTabCapture(api, { tabId, origin, documentId, signal, imageBytes = maxImageBytes, region, pictureId, elementRef, session }) {
  signal?.throwIfAborted();
  const selection = validateRegion(region);
  const debuggerSession = session ?? await acquireDebugger(api, { tabId, signal });
  const { send } = debuggerSession;
  const close = session ? async () => {} : debuggerSession.close;

  async function captureFrame(currentDocument, verify, readPointer) {
    verify();
    const { picture: initialPicture, ...before } = await maskRegions(api, tabId, currentDocument, origin, pictureId, elementRef);
    const viewport = { width: before.width, height: before.height };
    if (Object.values(viewport).some((size) => !Number.isFinite(size) || size <= 0)) {
      throw new Error('There is no visible viewport to capture.');
    }
    const clipped = visibleRegion(before.selection ?? selection, viewport);
    verify();
    const { data } = await send('Page.captureScreenshot', {
      format: 'jpeg', quality: 68, fromSurface: true, captureBeyondViewport: false,
      clip: { x: before.x, y: before.y, width: before.width, height: before.height, scale: Math.min(1, 960 / Math.max(before.width, before.height)) },
    });
    verify();
    const { picture: finalPicture, ...after } = await maskRegions(api, tabId, currentDocument, origin, pictureId, elementRef);
    const pointer = readPointer ? visiblePointer(await readPointer(), after) : undefined;
    verify();
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      const error = new Error('The page shifted during capture. Try again when it settles.');
      error.name = 'CaptureGeometryChanged';
      throw error;
    }
    const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      const scale = Math.min(1, 900 / Math.max(bitmap.width, bitmap.height));
      let canvas = new OffscreenCanvas(Math.ceil(bitmap.width * scale), Math.ceil(bitmap.height * scale));
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const xScale = canvas.width / before.width;
      const yScale = canvas.height / before.height;
      const pixels = clipped && cropPixels(clipped, canvas, xScale, yScale);
      let regionsMasked = 0;
      context.fillStyle = '#14201e';
      for (const [x, y, width, height] of before.rects) {
        const left = Math.floor(x * xScale) - 4;
        const top = Math.floor(y * yScale) - 4;
        const right = Math.ceil((x + width) * xScale) + 4;
        const bottom = Math.ceil((y + height) * yScale) + 4;
        context.fillRect(left, top, right - left, bottom - top);
        if (!pixels || (left < pixels.right && top < pixels.bottom && right > pixels.left && bottom > pixels.top)) regionsMasked++;
      }
      if (pixels) {
        const width = pixels.right - pixels.left;
        const height = pixels.bottom - pixels.top;
        const crop = new OffscreenCanvas(width, height);
        crop.getContext('2d').drawImage(canvas, pixels.left, pixels.top, width, height, 0, 0, width, height);
        canvas = crop;
      }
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
      let encoded = '';
      for (let index = 0; index < masked.length; index += 8192) {
        encoded += String.fromCharCode(...masked.subarray(index, index + 8192));
      }
      verify();
      return { mimeType: 'image/jpeg', data: btoa(encoded), width: canvas.width, height: canvas.height, regionsMasked,
        viewport, ...(clipped && { region: clipped }), ...(pointer && { pointer }),
        ...(initialPicture?.ready && finalPicture?.ready && { pointerReady: true }),
        ...(before.target && { target: before.target }) };
    } finally {
      bitmap.close();
    }
  }

  async function frame(currentDocument = documentId, readPointer) {
    let replaced = false;
    function onCommitted(details) {
      if (details.tabId === tabId && details.frameId === 0 && details.documentId !== currentDocument) replaced = true;
    }
    function verify() {
      signal?.throwIfAborted();
      if (replaced) throw new Error('The shared page changed during capture.');
    }
    api.webNavigation.onCommitted.addListener(onCommitted);
    try {
      return await captureFrame(currentDocument, verify, readPointer);
    } finally {
      api.webNavigation.onCommitted.removeListener(onCommitted);
    }
  }

  try {
    // Chrome may resize the viewport when it shows the debugger banner.
    if (!session) await new Promise((resolve) => setTimeout(resolve, 200));
    signal?.throwIfAborted();
    return { frame, close };
  } catch (error) {
    await close();
    throw error;
  }
}
