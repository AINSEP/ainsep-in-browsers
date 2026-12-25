import { maxImageBytes } from '../../protocol/tools.js';

function comparisonReason(previous, current) {
  if (!previous) return 'baseline_missing';
  if (previous.documentId !== current.documentId) return 'document_changed';
  if (previous.fullPage !== current.fullPage) return 'capture_mode_changed';
  if (previous.geometryKey !== current.geometryKey) return 'geometry_changed';
}

export async function screenshotChanges(context, state, { image, input, scope }) {
  const { pixels } = image;
  const { fullPage = false, changes, imageBytes = maxImageBytes } = input;
  if (!pixels) return changes ? { changes: { compared: false, reason: 'baseline_missing' } } : {};
  const geometryKey = JSON.stringify({ ...pixels.geometry, scale: image.scale });
  const current = { documentId: scope.documentId, fullPage, geometryKey, pixels };
  if (!changes) return { baseline: current };
  const previous = state.captureBaseline;
  const reason = comparisonReason(previous, current);
  if (reason) return { baseline: current, changes: { compared: false, reason } };
  const compared = await context.capture.compareView({
    previous: previous.pixels,
    current: pixels,
    imageBytes,
    mimeType: image.mimeType,
    fullPage,
  });
  return { baseline: current, ...compared };
}
