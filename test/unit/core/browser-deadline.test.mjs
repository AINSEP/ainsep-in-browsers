import assert from 'node:assert/strict';
import test from 'node:test';
import { withBrowserDeadline } from '../../../src/core/browser-deadline.js';

test('a browser read that never settles becomes an actionable error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = withBrowserDeadline(new Promise(() => {}), 'Browser storage did not respond.');
  const rejected = assert.rejects(read, /Browser storage did not respond/);
  t.mock.timers.tick(3000);
  await rejected;

  assert.deepEqual(await withBrowserDeadline(Promise.resolve({ ready: true }), 'Unexpected timeout'), { ready: true });
  await assert.rejects(withBrowserDeadline(Promise.reject(new Error('Access denied')), 'Unexpected timeout'), /Access denied/);
});

test('a custom browser deadline uses and clears the supplied timer', async () => {
  let expire;
  const timer = {};
  const cleared = [];
  const request = withBrowserDeadline(new Promise(() => {}), 'Fixture timed out.', {
    milliseconds: 19,
    setTimeout(callback, delay) {
      expire = callback;
      assert.equal(delay, 19, 'pass the requested duration to the timer');
      return timer;
    },
    clearTimeout(handle) {
      cleared.push(handle);
    },
  });
  const rejected = assert.rejects(request, { message: 'Fixture timed out.' }, 'use the deadline message on timeout');
  expire();
  await rejected;
  assert.deepEqual(cleared, [timer], 'clear the same timer after the request settles');
});
