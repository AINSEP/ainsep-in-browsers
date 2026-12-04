import assert from 'node:assert/strict';
import test from 'node:test';
import { fitEncoded } from '../../../src/chrome/bounded-text.js';

test('encoded truncation keeps the prefix before a surrogate pair at the cut', () => {
  // This budget puts the initial cut between the two UTF-16 units of the emoji.
  assert.deepEqual(fitEncoded('a😀bb', 4), { text: 'a', truncated: true });
});
