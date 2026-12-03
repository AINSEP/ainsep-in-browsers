import assert from 'node:assert/strict';
import test from 'node:test';
import { clipCaption, drawVisualOverlays, maxClipCaptionLength } from '../../../../src/chrome/visual/visual-overlays.js';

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

test('a narrow image wraps captions into at most three lines and constrains the text width', () => {
  const { context, calls } = recordingCanvas();
  drawVisualOverlays(context, { x: 20, y: 10, width: 210, height: 90 }, {
    caption: 'Alpha bravo charlie delta echo foxtrot golf',
  });
  const text = calls.filter(([method]) => method === 'fillText');
  assert.deepEqual(text.map(([, label]) => label), ['Alpha bravo', 'charlie delta', 'echo foxtrot golf']);
  assert.ok(text[0][3] < text[1][3] && text[1][3] < text[2][3], 'caption lines run top to bottom');
  assert.ok(text[2][4] < context.measureText(text[2][1]).width, 'the last line is constrained to the available image width');
});

test('tiny images retain the click ring and restore the canvas while omitting illegible labels', () => {
  const { context, calls } = recordingCanvas();
  drawVisualOverlays(context, { x: 10, y: 14, width: 24, height: 24 }, {
    caption: 'Caption', elapsedMs: 50, pointer: { click: { x: 0.5, y: 0.5, ageMs: 0 } },
  });
  assert.deepEqual(calls.filter(([method]) => method === 'arc').map((call) => call.slice(1, 4)), [[22, 26, 8]]);
  assert.ok(calls.every(([method]) => method !== 'fillText'));
  assert.deepEqual(calls.at(-1), ['restore']);
});

test('pointer geometry rejects nonfinite coordinates, out-of-bounds rows, and invalid ages', () => {
  const { context, calls } = recordingCanvas();
  const sample = { x: 0.25, y: 0.5, ageMs: 10 };
  for (const invalid of [{ x: NaN }, { y: Infinity }, { ageMs: NaN }, { y: -0.01 }, { y: 1 }, { ageMs: -1 }]) {
    drawVisualOverlays(context, frame, { elapsedMs: 500, pointer: { position: { ...sample, ...invalid } } });
  }
  assert.deepEqual(calls, []);
});

test('a click at the frame origin keeps its ring when elapsed time is unavailable and clamps a negative timestamp', () => {
  const { context, calls } = recordingCanvas();
  const pointer = { click: { x: 0, y: 0, ageMs: 1800 } };
  drawVisualOverlays(context, frame, { elapsedMs: NaN, pointer });
  assert.deepEqual(calls.filter(([method]) => method === 'arc').map(([, x, y]) => [x, y]), [[frame.x, frame.y]]);
  assert.ok(calls.every(([method]) => method !== 'fillText'));

  drawVisualOverlays(context, frame, { elapsedMs: 100, pointer });
  assert.deepEqual(calls.filter(([method]) => method === 'fillText').map(([, text]) => text), ['00:00.0']);
});

test('an overlay drawing failure restores canvas state before propagating', () => {
  const { context, calls } = recordingCanvas();
  const error = new Error('Unable to draw caption');
  context.fillText = () => { throw error; };
  assert.throws(() => drawVisualOverlays(context, frame, { caption: 'Caption' }), error);
  assert.deepEqual(calls.at(-1), ['restore']);
});
