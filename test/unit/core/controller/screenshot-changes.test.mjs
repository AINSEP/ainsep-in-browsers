import assert from 'node:assert/strict';
import test from 'node:test';
import { screenshotChanges } from '../../../../src/core/controller/screenshot-changes.js';

test('changes track the last successful masked view and explain incompatibilities', async (t) => {
  const comparison = { changes: { compared: true }, image: { data: 'outlined' } };
  const compareView = t.mock.fn(async () => comparison);
  const context = { capture: { compareView } };
  const image = { mimeType: 'image/png', scale: 'css', pixels: { geometry: { x: 2 }, masks: [] } };
  const scope = { documentId: 'exact-document' };
  const request = { image, scope, input: { changes: true, imageBytes: 5000 } };
  const withoutPixels = { ...request, image: {} };
  assert.deepEqual(await screenshotChanges(context, {}, { ...withoutPixels, input: {} }), {});
  assert.deepEqual(await screenshotChanges(context, {}, withoutPixels), {
    changes: { compared: false, reason: 'baseline_missing' },
  });
  const first = await screenshotChanges(context, {}, request);
  assert.equal(first.changes.reason, 'baseline_missing');
  const state = { captureBaseline: first.baseline };
  assert.deepEqual(await screenshotChanges(context, state, { ...request, input: {} }), { baseline: first.baseline });
  assert.equal(
    (await screenshotChanges(context, state, { ...request, scope: { documentId: 'replacement' } })).changes.reason,
    'document_changed',
  );
  assert.equal(
    (await screenshotChanges(context, state, { ...request, input: { changes: true, fullPage: true } })).changes.reason,
    'capture_mode_changed',
  );
  assert.equal(
    (await screenshotChanges(context, state, { ...request, image: { ...image, scale: 'device' } })).changes.reason,
    'geometry_changed',
  );
  assert.deepEqual(await screenshotChanges(context, state, request), { baseline: first.baseline, ...comparison });
  assert.deepEqual(compareView.mock.calls[0].arguments, [
    { previous: image.pixels, current: image.pixels, imageBytes: 5000, mimeType: 'image/png', fullPage: false },
  ]);
  assert.equal(
    state.captureBaseline,
    first.baseline,
    'the parent operation commits the baseline after capture succeeds',
  );
});
