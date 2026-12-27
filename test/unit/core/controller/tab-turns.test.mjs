import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, owner, tabId } from './fixture.mjs';

/** Holds the first page read of each snapshot until the test lets it go. */
async function queueFixture(t) {
  const fixture = await controllerFixture(t);
  const held = [];
  const { runInPage } = fixture.browser;
  fixture.browser.runInPage = async (id, documentId, operation) => {
    if (operation.kind === 'snapshot' && documentId === 'root') {
      const gate = Promise.withResolvers();
      held.push(gate);
      await gate.promise;
    }
    return runInPage(id, documentId, operation);
  };
  const reached = async (count) => {
    while (held.length < count) await setImmediate();
  };
  const snapshot = (signal) => fixture.call('browser_snapshot', {}, signal);
  const task = (action) => fixture.controller.call(owner, 'browser_handoff', { args: { action } });
  return { ...fixture, held, reached, snapshot, task };
}

test('calls for one tab wait their turn, and a cancelled one leaves the queue', async (t) => {
  const { held, reached, snapshot } = await queueFixture(t);
  const first = snapshot();
  const abort = new AbortController();
  const cancelled = assert.rejects(snapshot(abort.signal), /client cancelled/);
  const last = snapshot();
  await reached(1);
  await setImmediate();
  assert.equal(held.length, 1, 'queued calls do not reach the page');
  abort.abort(new Error('client cancelled'));
  await cancelled;
  held[0].resolve();
  assert.equal((await first).tabId, tabId);
  await reached(2);
  held[1].resolve();
  assert.equal((await last).tabId, tabId);
});

test('a handoff request waits for the running call', async (t) => {
  const { held, reached, snapshot, call, panel } = await queueFixture(t);
  const running = snapshot();
  await reached(1);
  const request = call('browser_handoff', { action: 'request', reason: 'manual' });
  await setImmediate();
  assert.deepEqual((await panel()).handoffs, []);
  const behind = assert.rejects(snapshot(), /waiting for you to resume/);
  held[0].resolve();
  await running;
  assert.equal((await request).status, 'waiting_for_user');
  await behind;
});

test('a queued call does not run after a take-over, Stop or release', async (t) => {
  for (const [act, message] of [
    [(controller) => controller.takeOver(tabId), /waiting for you to resume/],
    [(controller) => controller.stop(), /task stopped/],
    [(controller) => controller.release(tabId), /not shared/],
  ]) {
    const { controller, held, reached, snapshot } = await queueFixture(t);
    const running = snapshot().catch(() => undefined);
    const queued = assert.rejects(snapshot(), message);
    await reached(1);
    await act(controller);
    held[0].resolve();
    await running;
    await queued;
    assert.equal(held.length, 1);
  }
});

test('a queued call waits while its task is paused and ends when the tab is released', async (t) => {
  const { controller, held, reached, snapshot, task } = await queueFixture(t);
  const running = snapshot();
  const resumed = snapshot();
  await reached(1);
  await task('pause_task');
  held[0].resolve();
  await running;
  await setImmediate();
  assert.equal(held.length, 1, 'the queued call waits for the task to resume');
  await task('resume_task');
  await reached(2);
  const released = assert.rejects(snapshot(), /released/);
  await task('pause_task');
  held[1].resolve();
  await resumed;
  await setImmediate();
  controller.release(tabId);
  await released;
});
