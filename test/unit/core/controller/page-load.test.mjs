import assert from 'node:assert/strict';
import test from 'node:test';
import { beforeNavigation } from '../../../../src/core/controller/page-load.js';

const tabId = 7;

// Every pause moves the clock on by its length, so a wait runs out without real time passing.
function fixture(documentIds) {
  const clock = { now: 0 };
  const state = { loadsStarted: 0 };
  const reads = [...documentIds];
  const context = {
    now: () => clock.now,
    setTimer: (resolve, delay) => {
      clock.now += delay;
      resolve();
    },
    tabs: new Map([[tabId, state]]),
    browser: {
      tab: async () => ({ status: 'complete' }),
      frames: async () => [{ frameId: 0, documentId: reads.length > 1 ? reads.shift() : reads[0] }],
    },
  };
  return { context, clock };
}

test('a tab that is not shared has nothing to wait for', async () => {
  const { context } = fixture(['a']);
  context.tabs.clear();
  assert.equal(await beforeNavigation(context, tabId), undefined);
});

test('the wait follows the new document', async () => {
  const { context, clock } = fixture(['old', 'old', 'new']);
  const arrive = await beforeNavigation(context, tabId);
  await arrive();
  assert.ok(clock.now < 1_000, 'a new document ends the wait early');
});

test('a navigation within a page stops waiting after a moment', async () => {
  const { context, clock } = fixture(['same']);
  const arrive = await beforeNavigation(context, tabId);
  await arrive();
  assert.ok(clock.now >= 1_000 && clock.now < 2_000);
});

test('a tab that goes away ends the wait without an error', async () => {
  const { context } = fixture(['old']);
  context.browser.tab = async () => {
    throw new Error('No tab');
  };
  const arrive = await beforeNavigation(context, tabId);
  await assert.doesNotReject(arrive);
});

test('a cancelled call stops the wait', async () => {
  const { context, clock } = fixture(['old']);
  const abort = new AbortController();
  const arrive = await beforeNavigation(context, tabId, abort.signal);
  abort.abort();
  await arrive();
  assert.ok(clock.now < 1_000);
});
