import { maxImageBytes } from '../protocol/tools.js';
import {
  bindCaptureFrame,
  captureImage,
  captureOnce,
  captureViewport,
  closingOnFailure,
  fullPageClip,
  maskCapture,
  renderCapture,
  stitchCapture,
  validateRegion,
  verifyCaptureGeometry,
  visibleRegion,
} from '../webext/capture.js';

// Firefox renders any rectangle of the document, in page CSS pixels, without scrolling or a debugger. A viewport
// capture asks for the visible rectangle at device resolution; a full page asks for the whole document at a scale
// that keeps its long edge near the image limit.
function captureRect(before, viewport, { fullPage, settings }) {
  if (!fullPage) return { clip: { x: before.x, y: before.y, ...viewport }, options: {} };
  const clip = fullPageClip(before, settings?.scale);
  return { clip, options: { scale: clip.scale * before.pixelRatio } };
}

// captureTab returns a base64 PNG data URL.
function decodeDataUrl(dataUrl) {
  const data = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  const bytes = Uint8Array.from(data, (character) => character.charCodeAt(0));
  return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
}

async function captureFrame(api, target, frame) {
  const { tabId, fullPage, selection, imageBytes, settings } = target;
  const { verify } = frame;
  const mask = maskCapture(api, target, frame);
  verify();
  const { picture: initialPicture, ...before } = await mask('start');
  const viewport = captureViewport(before);
  const clipped = visibleRegion(before.selection ?? selection, viewport);
  const { clip, options } = captureRect(before, viewport, { fullPage, settings });
  verify();
  const capture = async ({ x, y, width, height }) => {
    const rect = { x, y, width, height };
    const dataUrl = await api.tabs.captureTab(tabId, { format: 'png', rect, ...options });
    verify();
    return decodeDataUrl(dataUrl);
  };
  const bitmap = await (fullPage ? stitchCapture(clip, options.scale, capture) : capture(clip));
  const finalPicture = await closingOnFailure(bitmap, async () => {
    const { picture, ...after } = await mask('finish');
    verify();
    verifyCaptureGeometry(before, after);
    return picture;
  });
  const rendered = await renderCapture(bitmap, { fullPage, before, clip, clipped, imageBytes, verify, settings });
  return captureImage({ ...rendered, viewport, clipped }, { fullPage, before, initialPicture, finalPicture });
}

function openCapture(api, target) {
  const {
    tabId,
    origin,
    documentId,
    signal,
    imageBytes = maxImageBytes,
    region,
    pictureId,
    elementRef,
    maskRefs,
    fullPage,
    settings,
  } = target;
  signal?.throwIfAborted();
  const selection = validateRegion(region);
  const capture = (frame) =>
    captureFrame(
      api,
      { tabId, origin, pictureId, elementRef, maskRefs, fullPage, selection, imageBytes, settings },
      frame,
    );
  const frame = bindCaptureFrame(api, { tabId, documentId, origin, fullPage, signal }, capture);
  return { frame, close: async () => {} };
}

export function createFirefoxCapture(api) {
  return {
    screenshot: (target) => captureOnce(api, target, openCapture),
    open: async (target) => openCapture(api, target),
  };
}
