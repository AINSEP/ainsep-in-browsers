import assert from 'node:assert/strict';
import test from 'node:test';
import { clipCaption, drawVisualOverlays, maxClipCaptionLength } from '../lib/visual-overlays.js';

const frame = { x: 15, y: 30, width: 640, height: 360 };

function recordingCanvas() {
  const calls = [];
  const context = { measureText: (text) => ({ width: 13 * text.length }) };
  for (const method of ['save', 'restore', 'beginPath', 'rect', 'clip', 'arc', 'fill', 'stroke', 'fillText', 'fillRect']) {
    context[method] = (...args) => calls.push([method, ...args]);
  }
  return { context, calls };
}

test('overlays map normalized pointer positions into the masked letterboxed image and label click time', () => {
  const { context, calls } = recordingCanvas();
  drawVisualOverlays(context, frame, {
    elapsedMs: 6000,
    pointer: { position: { x: 0.25, y: 0.5, ageMs: 100 }, click: { x: 0.75, y: 0.1, ageMs: 500 } },
    caption: 'This caption stays in the clip.',
  });

  assert.equal(context.globalCompositeOperation, 'source-over');
  assert.deepEqual(calls.slice(0, 4), [['save'], ['beginPath'], ['rect', 15, 30, 640, 360], ['clip']]);
  assert.deepEqual(calls.filter(([method]) => method === 'arc').map(([, x, y]) => [x, y]), [[175, 210], [495, 66]]);
  assert.deepEqual(calls.filter(([method]) => method === 'fillText').map(([, text]) => text),
    ['00:05.5', 'This caption stays in the clip.']);
  assert.deepEqual(calls.at(-1), ['restore']);
});

test('plain clips draw no overlay, and stale or out-of-viewport markers are ignored', () => {
  const { context, calls } = recordingCanvas();
  drawVisualOverlays(context, frame, { elapsedMs: 5000, caption: '' });
  drawVisualOverlays(context, frame, { elapsedMs: 5000, pointer: {
    position: { x: 0.5, y: 0.25, ageMs: 1501 }, click: { x: 1, y: 0.6, ageMs: 500 },
  } });
  drawVisualOverlays(context, frame, { elapsedMs: 5000, pointer: {
    position: { x: -0.1, y: 0.25, ageMs: 10 }, click: { x: 0.4, y: 0.6, ageMs: 1801 },
  } });
  assert.deepEqual(calls, []);
});

test('user captions are length bounded and drawn as literal text without requiring pointer tracking', () => {
  assert.equal(clipCaption('  First\tframe\u00a0 of\n  clip  '), 'First frame of clip');
  assert.equal(clipCaption('a'.repeat(200)).length, maxClipCaptionLength);
  const { context, calls } = recordingCanvas();
  drawVisualOverlays(context, frame, { elapsedMs: 300, caption: clipCaption(' <b>Literal caption</b> ') });
  assert.deepEqual(calls.filter(([method]) => method === 'fillText').map(([, text]) => text), ['<b>Literal caption</b>']);
  assert.ok(calls.every(([method]) => method !== 'arc'));
});
