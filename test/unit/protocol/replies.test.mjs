import assert from 'node:assert/strict';
import test from 'node:test';
import { fitsMessage, fitToolReply, replySizeError } from '../../../src/protocol/replies.js';
import { maxMessageBytes } from '../../../src/protocol/tools.js';

test('compact replies preserve the longest fitting prefix and count omitted receipts', () => {
  const entry = { text: '🌲'.repeat(maxMessageBytes / 16) };
  const result = { complete: true, entries: Array(5).fill(entry), omittedEntries: 2 };
  const input = { id: 1, result };
  const fitted = fitToolReply(input);
  assert.ok(fitsMessage(fitted));
  assert.deepEqual(fitted, { id: 1, result: { complete: true, entries: Array(3).fill(entry), omittedEntries: 4 } });
  assert.equal(result.entries.length, 5);
});

test('a single oversized receipt can be omitted and oversized summary metadata reports a transport error', () => {
  const text = 'x'.repeat(maxMessageBytes);
  assert.deepEqual(fitToolReply({ id: 1, result: { complete: true, entries: [{ text }] } }), {
    id: 1,
    result: { complete: true, entries: [], omittedEntries: 1 },
  });
  for (const result of [{ text }, { text, entries: [{ text }] }, undefined]) {
    assert.deepEqual(fitToolReply({ id: 2, result, error: text }), { id: 2, error: replySizeError });
  }
});
