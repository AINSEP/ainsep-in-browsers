import assert from 'node:assert/strict';
import test from 'node:test';
import { clip, encodedSize, fitEncoded } from '../../../src/core/bounded-text.js';

test('encoded truncation keeps the prefix before a surrogate pair at the cut', () => {
  // This budget puts the initial cut between the two UTF-16 units of the emoji.
  assert.deepEqual(fitEncoded('a😀bb', 4), { text: 'a', truncated: true });
});

test('JSON byte accounting includes escapes and preserves text that fills the exact budget', () => {
  // The quotes, newline escape, and emoji occupy two, two, and four bytes respectively.
  const text = '\n😀';
  assert.equal(encodedSize(text), 8);
  assert.deepEqual(fitEncoded(text, 8), { text, truncated: false });
  assert.deepEqual(fitEncoded(text, 7), { text: '\n', truncated: true });
});

test('character clipping adds an ellipsis only when it removes text', () => {
  assert.equal(clip('Notes', 5), 'Notes');
  assert.equal(clip('Notes', 4), 'Note…');
});
