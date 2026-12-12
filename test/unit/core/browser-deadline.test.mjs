import assert from 'node:assert/strict';
import test from 'node:test';
import { withBrowserDeadline } from '../../../src/core/browser-deadline.js';

test('a browser read that never settles becomes an actionable error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = withBrowserDeadline(new Promise(() => {}), 'Browser storage did not respond.');
  const rejected = assert.rejects(read, /Browser storage did not respond/);
  let settled = false;
  const markSettled = () => { settled = true; };
  void read.then(markSettled, markSettled);
  t.mock.timers.tick(2999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'the read gets its whole default deadline');
  t.mock.timers.tick(1);
  await rejected;

  const value = { ready: true };
  assert.equal(await withBrowserDeadline(Promise.resolve(value), 'Unexpected timeout'), value);
  const failure = new Error('Access denied');
  await assert.rejects(withBrowserDeadline(Promise.reject(failure), 'Unexpected timeout'), (error) => error === failure);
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

test('browser deadlines clear their timers on both resolution and an original browser error', async (t) => {
  const timer = Symbol('timer');
  const setTimeout = t.mock.fn(() => timer);
  const clearTimeout = t.mock.fn();
  const options = { setTimeout, clearTimeout };
  const value = { ready: true };
  assert.equal(await withBrowserDeadline(Promise.resolve(value), 'Unexpected timeout', options), value);
  assert.deepEqual(clearTimeout.mock.calls.map(({ arguments: args }) => args), [[timer]]);

  const failure = new Error('Access denied');
  await assert.rejects(withBrowserDeadline(Promise.reject(failure), 'Unexpected timeout', options), (error) => {
    assert.equal(error, failure);
    return true;
  });
  assert.deepEqual(clearTimeout.mock.calls.map(({ arguments: args }) => args), [[timer], [timer]]);
});
