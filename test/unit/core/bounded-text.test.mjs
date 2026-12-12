import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { clip, encodedSize, fitEncoded } from '../../../src/core/bounded-text.js';

test('encoded truncation keeps the prefix before a surrogate pair at the cut', () => {
  // This budget puts the initial cut between the two UTF-16 units of the emoji.
  assert.deepEqual(fitEncoded('a😀bb', 4), { text: 'a', truncated: true });
});

test('an impossible JSON string budget returns empty truncated text without looping', async () => {
  const worker = new Worker(
    `import { parentPort } from 'node:worker_threads';
     import { fitEncoded } from "${new URL('../../../src/core/bounded-text.js', import.meta.url)}";
     parentPort.postMessage([fitEncoded('abc', 1), fitEncoded('', 0), fitEncoded('abc', 2)]);`,
    { eval: true },
  );
  try {
    const [results] = await once(worker, 'message', { signal: AbortSignal.timeout(1500) });
    const expected = { text: '', truncated: true };
    assert.deepEqual(results, [expected, expected, expected]);
    // Repeat the boundary in the test process after the worker proves it terminates.
    assert.deepEqual(fitEncoded('abc', 1), expected);
    assert.deepEqual(fitEncoded('', 2), { text: '', truncated: false });
  } finally {
    await worker.terminate();
  }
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
