import assert from 'node:assert/strict';
import test from 'node:test';
import { wholeOutline } from '../../../src/core/outline-pages.js';

test('the whole outline follows each cursor and keeps the last totals', async () => {
  const replies = [
    { frames: [{ frameId: 0, omitted: true }], skippedFrames: 0, nextCursor: 'more' },
    { frames: [{ frameId: 0, omitted: false }], skippedFrames: 1 },
  ];
  const calls = [];
  const outline = await wholeOutline(async (more) => (calls.push(more), replies.shift()));
  assert.deepEqual(calls, [{}, { cursor: 'more' }]);
  assert.deepEqual(
    outline.frames.map(({ omitted }) => omitted),
    [true, false],
  );
  assert.equal(outline.skippedFrames, 1);
});
