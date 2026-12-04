import assert from 'node:assert/strict';
import test from 'node:test';
import { ask, cancelTabApprovals, finishApproval } from '../../../../src/core/controller/approvals.js';

const request = {
  owner: 'owner',
  tabId: 7,
  origin: 'https://fixture.test',
  description: 'Click Continue',
  preview: 'data:image/jpeg;base64,fixture',
  points: [{ x: 0.5, y: 0.5 }],
};

function fixture(t) {
  let sequence = 0;
  return {
    reviewActions: true,
    approvals: new Map(),
    clients: new Map([[request.owner, 'Sidebar']]),
    paused: false,
    newId: () => String(++sequence),
    setTimer: t.mock.fn((callback) => callback),
    clearTimer: t.mock.fn(),
    onChange: t.mock.fn(),
  };
}

test('approval rejects suspended or aborted requests without allocating pending state', async (t) => {
  const context = fixture(t);
  assert.equal(await ask(context, { ...request, signal: AbortSignal.abort() }), false, 'reject a pre-aborted call');
  context.paused = true;
  assert.equal(await ask(context, request), false, 'reject while stopped');
  assert.equal(context.approvals.size, 0, 'create no approval entry');
  assert.equal(context.setTimer.mock.callCount(), 0, 'schedule no expiry');
  assert.equal(context.onChange.mock.callCount(), 0, 'publish no approval');
});

test('production actions return immediately without publishing a review', async (t) => {
  const context = fixture(t);
  delete context.reviewActions;
  assert.equal(await ask(context, request), true);
  assert.equal(await ask(context, { ...request, signal: AbortSignal.abort() }), false);
  assert.equal(context.approvals.size, 0);
  assert.equal(context.setTimer.mock.callCount(), 0);
  assert.equal(context.onChange.mock.callCount(), 0);
});

test('approval preserves review metadata, and only the first decision counts', async (t) => {
  const context = fixture(t);
  const abort = new AbortController();
  const remove = t.mock.method(abort.signal, 'removeEventListener');
  const pending = ask(context, { ...request, signal: abort.signal });
  const [[id, entry]] = context.approvals;
  const { timer, resolve, ...review } = entry;
  assert.deepEqual(review, { ...request, label: 'Sidebar' }, 'keep the exact review metadata');
  assert.equal(typeof resolve, 'function', 'expose a pending decision internally');
  assert.equal(context.setTimer.mock.calls[0].arguments[1], 100_000, 'bound approval lifetime');
  finishApproval(context, id, true);
  finishApproval(context, id, false);
  abort.abort();
  timer();
  assert.equal(await pending, true, 'keep the first decision');
  assert.equal(remove.mock.callCount(), 1, 'remove the abort listener once');
  assert.deepEqual(
    context.clearTimer.mock.calls.map(({ arguments: args }) => args),
    [[timer]],
    'clear the timer once',
  );
  assert.equal(context.onChange.mock.callCount(), 2, 'publish one creation and one completion');
});

test('approval ends on timeout, abort and tab-specific release', async (t) => {
  const context = fixture(t);
  const abort = new AbortController();
  const waiting = ask(context, { ...request, signal: abort.signal });
  const expires = ask(context, { ...request, tabId: 8 });
  const released = ask(context, { ...request, tabId: 9 });
  cancelTabApprovals(context, 9);
  assert.equal(await released, false, 'resolve the released tab decision');
  assert.equal(context.approvals.size, 2, 'leave decisions for other tabs pending');
  abort.abort();
  assert.equal(await waiting, false, 'resolve an aborted call');
  context.approvals.get('2').timer();
  assert.equal(await expires, false, 'resolve the expired call');
  assert.equal(context.approvals.size, 0, 'discard all completed entries');
});
