import assert from 'node:assert/strict';
import test from 'node:test';
import { createArtifacts } from '../../../../src/core/file-export.js';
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

test('a fragmented screenshot keeps the image and returns a bounded region list with a complete artifact', async () => {
  const regions = Array.from({ length: 4500 }, (_, x) => ({ x, y: 0, width: 1, height: 1 }));
  const outline = { mimeType: 'image/png', data: 'cGl4ZWxz' };
  const compareView = async () => ({ changes: { compared: true, changed: true, regions }, image: outline });
  const artifacts = createArtifacts();
  const context = { artifacts, now: () => 1, capture: { compareView } };
  const image = { mimeType: 'image/png', pixels: { geometry: { width: 6000 } } };
  const scope = { documentId: 'frame' };
  const options = { image, scope, input: {}, owner: 'owner' };
  const first = await screenshotChanges(context, {}, options);
  const reply = await screenshotChanges(
    context,
    { captureBaseline: first.baseline },
    { ...options, input: { changes: true } },
  );
  assert.equal(reply.image, outline);
  assert.equal(reply.changes.regionCount, regions.length);
  assert.ok(reply.changes.regions.length < regions.length);
  const saved = artifacts.get('owner', reply.changes.regionFileId);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(saved.chunks[0])), regions);
});

test('large full-page screenshots leave a size marker instead of retaining their canvas', async (t) => {
  const compareView = t.mock.fn();
  const context = { capture: { compareView } };
  const scope = { documentId: 'page' };
  const pixels = { geometry: { width: 4000, height: 8000 }, canvas: {} };
  const input = { fullPage: true };
  const request = { scope, input, image: { pixels } };
  const { baseline } = await screenshotChanges(context, {}, request);
  assert.equal(baseline.pixels, undefined);
  const changes = { compared: false, reason: 'baseline_too_large' };
  const next = { ...request, input: { ...input, changes: true } };
  assert.deepEqual((await screenshotChanges(context, {}, next)).changes, changes);
  next.image = { pixels: { ...pixels, geometry: { width: 640, height: 480 } } };
  const after = await screenshotChanges(context, { captureBaseline: baseline }, next);
  assert.deepEqual(after.changes, changes);
  assert.equal(after.baseline.pixels, next.image.pixels);
  assert.equal(compareView.mock.callCount(), 0);
});

test('a Retina laptop capture keeps its baseline', async () => {
  const pixels = { geometry: { width: 2880, height: 1800 } };
  const request = { scope: { documentId: 'page' }, input: {}, image: { pixels } };
  const { baseline } = await screenshotChanges({}, {}, request);
  assert.equal(baseline.pixels, pixels);
});
