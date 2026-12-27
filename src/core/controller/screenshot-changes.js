import { maxImageBytes } from '../../protocol/tools.js';
import { storeGenerated } from './generated-files.js';

// Keep rectangles within the structured reply budget beside a full-size preview.
const inlineRegions = 64;
// A 1440x900 Retina capture is 5.2 million pixels. RGBA takes four bytes each, so a tab's baseline stays within 32 MiB.
const baselinePixels = 8 * 1024 * 1024;

function comparisonReason(previous, current) {
  if (!current.pixels) return 'baseline_too_large';
  if (!previous) return 'baseline_missing';
  if (previous.documentId !== current.documentId) return 'document_changed';
  if (previous.fullPage !== current.fullPage) return 'capture_mode_changed';
  if (!previous.pixels) return 'baseline_too_large';
  if (previous.geometryKey !== current.geometryKey) return 'geometry_changed';
}

export async function screenshotChanges(context, state, { image, input, scope, owner }) {
  const { pixels } = image;
  const { fullPage = false, changes, imageBytes = maxImageBytes } = input;
  if (!pixels) return changes ? { changes: { compared: false, reason: 'baseline_missing' } } : {};
  const geometryKey = JSON.stringify({ ...pixels.geometry, scale: image.scale });
  const { width, height } = pixels.geometry;
  const retained = width * height > baselinePixels ? undefined : pixels;
  const current = { documentId: scope.documentId, fullPage, geometryKey, pixels: retained };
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
  return { baseline: current, ...compared, changes: retainRegions(context, owner, compared.changes) };
}

function retainRegions(context, owner, changes) {
  const { regions } = changes;
  if (!regions || regions.length <= inlineRegions) return changes;
  const chunks = [new TextEncoder().encode(JSON.stringify(regions))];
  const file = storeGenerated(context, owner, {
    filename: `screenshot-change-regions-${context.now()}.json`,
    mimeType: 'application/json',
    chunks,
  });
  return {
    ...changes,
    regions: regions.slice(0, inlineRegions),
    regionCount: regions.length,
    regionFileId: file.fileId,
    regionsOmitted: regions.length - inlineRegions,
  };
}
