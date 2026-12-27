import assert from 'node:assert/strict';
import test from 'node:test';
import { claimTurn, untilTurn } from '../../../../src/core/controller/tab-turns.js';

test('calls for one tab wait their turn and the queue of an idle tab is dropped', async () => {
  const busy = new Map();
  const first = claimTurn(busy, 1);
  const second = claimTurn(busy, 1);
  const other = claimTurn(busy, 2);
  assert.equal(first.previous, undefined);
  assert.equal(other.previous, undefined);
  let reached = false;
  const waiting = untilTurn(second).then(() => (reached = true));
  await Promise.resolve();
  assert.equal(reached, false);
  first.release();
  await waiting;
  second.release();
  other.release();
  assert.equal(busy.size, 0);
});

test('a cancelled wait rejects with its reason and the later calls keep the order', async () => {
  const busy = new Map();
  const first = claimTurn(busy, 1);
  const cancelled = claimTurn(busy, 1);
  const last = claimTurn(busy, 1);
  const abort = new AbortController();
  const waiting = untilTurn(cancelled, abort.signal);
  abort.abort(new Error('Stopped.'));
  await assert.rejects(waiting, /Stopped/);
  cancelled.release();
  await assert.rejects(untilTurn(last, abort.signal), /Stopped/);
  let reached = false;
  const after = untilTurn(last, new AbortController().signal).then(() => (reached = true));
  await Promise.resolve();
  assert.equal(reached, false, 'the first call still holds the tab');
  first.release();
  await after;
  last.release();
  assert.equal(busy.size, 0);
});
