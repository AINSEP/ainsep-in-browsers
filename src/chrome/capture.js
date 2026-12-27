import { maxImageBytes } from '../protocol/tools.js';
import {
  bindCaptureFrame, captureImage, captureOnce, captureViewport, fullPageClip, hasExplicitEncoding, maskCapture, renderCapture,
  maxViewportImageDimension, stitchCapture, validateRegion, verifyCaptureGeometry, visibleRegion,
} from '../webext/capture.js';
import { acquireDebugger } from './debugger-lease.js';

function matchesViewports({ cssLayoutViewport, cssVisualViewport }, { x, y, width, height }, near) {
  const scrolled = (viewport) => viewport && near(viewport.pageX, x) && near(viewport.pageY, y);
  const sized = (viewport) => scrolled(viewport) && near(viewport.clientWidth, width) && near(viewport.clientHeight, height);
  // Pinch zoom shrinks and moves only the visual viewport, so only the document's scroll can be compared then.
  return cssVisualViewport.scale === 1
    ? sized(cssLayoutViewport) && sized(cssVisualViewport) : scrolled(cssLayoutViewport);
}

function matchesContent({ cssContentSize }, { documentSize }, near) {
  return cssContentSize?.x === 0 && cssContentSize.y === 0
    && near(cssContentSize.width, documentSize.width) && near(cssContentSize.height, documentSize.height);
}

function verifyFullPageLayout(layout, before) {
  // At a browser zoom, Chrome rounds some of these sizes to whole CSS pixels and reports others as fractions.
  const tolerance = layout.cssVisualViewport?.zoom === 1 ? 0 : 1;
  const near = (first, second) => Math.abs(first - second) <= tolerance;
  if (!layout.cssVisualViewport || !matchesContent(layout, before, near) || !matchesViewports(layout, before, near)) {
    throw new Error('Chrome and the shared document reported different full-page geometry. Try a viewport screenshot.');
  }
}

// Chrome reads a screenshot clip in device-independent pixels, which differ from the page's CSS pixels at a browser zoom.
function deviceClip({ x, y, width, height, scale }, { cssVisualViewport: { zoom } }) {
  return { x: x * zoom, y: y * zoom, width: width * zoom, height: height * zoom, scale };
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

function cropPointer(pointer, { viewport, clipped }) {
  if (!pointer || !clipped) return pointer;
  const result = {};
  for (const [kind, sample] of Object.entries(pointer)) {
    const x = (sample.x * viewport.width - clipped.x) / clipped.width;
    const y = (sample.y * viewport.height - clipped.y) / clipped.height;
    result[kind] = { ...sample, x, y };
  }
  return result;
}

function verifyFullPageImage(bitmap, clip, pixelRatio) {
  if (['width', 'height'].some((axis) => Math.abs(bitmap[axis] - clip[axis] * clip.scale * pixelRatio) > 1)) {
    throw new Error('Chrome returned unexpected full-page image dimensions. Try a viewport screenshot.');
  }
}

function screenshotClip(before, viewport, { fullPage, clipped, settings }) {
  if (fullPage) return fullPageClip(before, settings?.scale);
  if (hasExplicitEncoding(settings)) return { x: before.x, y: before.y, ...viewport, scale: 1 };
  // Request only the CSS pixels the returned image can hold on its long edge. A region sizes the request by itself,
  // so a small region arrives at device resolution and can be cropped sharply.
  const extent = clipped ?? viewport;
  const scale = Math.min(1, maxViewportImageDimension / Math.max(extent.width, extent.height));
  return { x: before.x, y: before.y, ...viewport, scale };
}

function screenshotOptions(format, clip, fullPage) {
  return { format, ...(format === 'jpeg' && { quality: 68 }),
    fromSurface: true, captureBeyondViewport: Boolean(fullPage), clip };
}

// A bitmap holds graphics memory until it is closed, so a check that fails after the capture must release it.
async function closingOnFailure(bitmap, work) {
  try {
    return await work();
  } catch (error) {
    bitmap.close();
    throw error;
  }
}

// A full page can be larger than one render, so it arrives as tiles. A viewport is one screenshot.
function screenshotBitmap(send, { clip, layout, fullPage, settings, verify, pixelRatio }) {
  const format = fullPage || hasExplicitEncoding(settings) ? 'png' : 'jpeg';
  const capture = async (part) => {
    const options = screenshotOptions(format, deviceClip(part, layout), fullPage);
    const { data } = await send('Page.captureScreenshot', options);
    verify();
    const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: `image/${format}` }));
    if (fullPage) await closingOnFailure(bitmap, () => verifyFullPageImage(bitmap, part, pixelRatio));
    return bitmap;
  };
  return fullPage ? stitchCapture(clip, clip.scale * pixelRatio, capture) : capture(clip);
}

async function captureFrame(api, target, frame) {
  const { fullPage, selection, imageBytes, send, settings } = target;
  const { verify, readPointer } = frame;
  const mask = maskCapture(api, target, frame);
  verify();
  const { picture: initialPicture, ...before } = await mask('start');
  const viewport = captureViewport(before);
  const clipped = visibleRegion(before.selection ?? selection, viewport);
  const clip = screenshotClip(before, viewport, { fullPage, clipped, settings });
  const layout = await send('Page.getLayoutMetrics');
  if (fullPage) verifyFullPageLayout(layout, before);
  verify();
  const shot = { clip, layout, fullPage, settings, verify, pixelRatio: before.pixelRatio };
  const bitmap = await screenshotBitmap(send, shot);
  const { finalPicture, pointer } = await closingOnFailure(bitmap, async () => {
    if (fullPage) verifyFullPageLayout(await send('Page.getLayoutMetrics'), before);
    const { picture, ...after } = await mask('finish');
    const sample = readPointer ? visiblePointer(await readPointer(), after) : undefined;
    verify();
    verifyCaptureGeometry(before, after);
    return { finalPicture: picture, pointer: sample };
  });
  const rendered = await renderCapture(bitmap, { fullPage, before, clip, clipped, imageBytes, verify, settings });
  return captureImage({ ...rendered, viewport, clipped, pointer: cropPointer(pointer, { viewport, clipped }) }, { fullPage, before, initialPicture, finalPicture });
}

// Keep both geometry probes and the screenshot together when a clip and a tool share the tab.
const queues = new WeakMap();

function queuedFrame(api, tabId, frame) {
  const tabs = queues.get(api) ?? new Map();
  queues.set(api, tabs);
  return async (...args) => {
    const previous = tabs.get(tabId);
    const done = Promise.withResolvers();
    tabs.set(tabId, done.promise);
    try {
      await previous;
      return await frame(...args);
    } finally {
      done.resolve();
      if (tabs.get(tabId) === done.promise) tabs.delete(tabId);
    }
  };
}

export async function openTabCapture(api, { tabId, origin, documentId, signal, imageBytes = maxImageBytes, region, pictureId, elementRef, fullPage, settings, session, kind = /** @type {const} */ ('operation') }) {
  signal?.throwIfAborted();
  const selection = validateRegion(region);
  const debuggerSession = session ?? await acquireDebugger(api, { tabId, signal, kind });
  const { send, check: checkLease } = debuggerSession;
  const close = session ? async () => {} : debuggerSession.close;

  const capture = (frame) => captureFrame(api, { tabId, origin, pictureId, elementRef, fullPage, selection, imageBytes, send, settings }, frame);
  const frame = bindCaptureFrame(api, { tabId, documentId, origin, fullPage, signal, checkLease }, capture);

  try {
    // Chrome may resize the viewport when it shows the debugger banner.
    if (!session) await new Promise((resolve) => setTimeout(resolve, 200));
    signal?.throwIfAborted();
    checkLease?.();
    return { frame: queuedFrame(api, tabId, frame), close };
  } catch (error) {
    await close();
    throw error;
  }
}

export function captureTab(api, target) {
  return captureOnce(api, target, openTabCapture);
}
