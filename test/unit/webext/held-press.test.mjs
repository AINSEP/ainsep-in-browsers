import assert from 'node:assert/strict';
import test from 'node:test';
import { keepPressed } from '../../../src/webext/held-press.js';

test('a hold lasts for its time', async () => {
  const started = performance.now();
  assert.equal(await keepPressed(30, {}), true);
  // Timers may fire a millisecond early.
  assert.ok(performance.now() - started >= 29);
});

test('a hold ends early when the page goes away and fails when the caller cancels', async () => {
  const page = new AbortController();
  const cancel = new AbortController();
  const signals = { signal: AbortSignal.any([page.signal, cancel.signal]), cancelSignal: cancel.signal };
  const left = keepPressed(60_000, signals);
  page.abort(new Error('The page changed.'));
  assert.equal(await left, false);

  const cancelled = keepPressed(60_000, { signal: cancel.signal, cancelSignal: cancel.signal });
  cancel.abort(new Error('Stopped'));
  await assert.rejects(cancelled, /^Error: Stopped$/);
});
