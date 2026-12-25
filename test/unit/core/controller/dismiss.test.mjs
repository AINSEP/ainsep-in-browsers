import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, childRef, ref } from './fixture.mjs';

async function dismissal(t, { choices, receipt, gone = true } = {}) {
  const fixture = await controllerFixture(t, {}, { reviewActions: false });
  const { browser } = fixture;
  const original = browser.runInPage;
  browser.frameGeometry = async (_tabId, _documentId, options) => options.point ?? { index: 0 };
  const calls = [];
  browser.runInPage = async (id, documentId, operation) => {
    calls.push({ documentId, ...operation });
    if (operation.kind === 'dismiss-scan') return scanReply(operation, choices);
    if (operation.kind === 'inspect') return { role: 'button', label: 'Fixture control', signature: 'same' };
    if (operation.kind === 'pointer-point') return { x: 2, y: 2 };
    if (operation.kind === 'act') return receipt ?? { dispatched: true };
    if (operation.kind === 'dismiss-gone') return { gone };
    return original(id, documentId, operation);
  };
  return { ...fixture, calls };
}

function scanReply(operation, choices) {
  const next = choices?.shift();
  if (!next) return { found: false };
  const { type, label, leftOn } = next;
  return {
    found: true,
    kind: next.kind ?? 'cookies',
    choice: operation.choice ?? 'decline',
    control: type && { ref: operation.matchRef, label, type },
    overlay: operation.overlayRef,
    leftOn,
  };
}

test('dismiss resolves new controls on each preference change and verifies the final overlay', async (t) => {
  const choices = [
    { type: 'manage', label: 'Manage preferences' },
    { type: 'optional', label: 'Analytics' },
    { type: 'save', label: 'Save preferences' },
  ];
  const { call, calls, finishReceipt } = await dismissal(t, { choices });
  await call('browser_snapshot');
  const result = call('browser_dismiss', { ref, frameId: 0 });
  await finishReceipt();
  await finishReceipt();
  await finishReceipt();
  const reply = await result;
  assert.equal(reply.dismissed, true);
  assert.equal(reply.verified, true);
  assert.deepEqual(
    reply.steps.map(({ label }) => label),
    ['Manage preferences', 'Analytics', 'Save preferences'],
  );
  const scans = calls.filter(({ kind }) => kind === 'dismiss-scan');
  assert.equal(scans[0].ref, ref);
  assert.equal(scans[0].dismissKind, 'auto');
  assert.ok(scans.slice(1).every(({ preferences }) => preferences));
  assert.equal(calls.at(-1).ref, scans.at(-1).overlayRef);
  assert.ok(calls.filter(({ kind }) => kind === 'act').every((operation) => !Object.hasOwn(operation, 'dismissal')));
  await assert.rejects(call('browser_dismiss', { ref: childRef, frameId: 0 }), /belongs to another frame/u);
  await assert.rejects(call('browser_dismiss', { frameId: 65 }), /frame is unavailable/u);
});

test('dismiss distinguishes no banner, an unverifiable close and an interrupted action', async (t) => {
  const missing = await dismissal(t);
  assert.deepEqual((await missing.call('browser_dismiss')).steps, []);
  assert.equal(missing.calls.filter(({ kind }) => kind === 'dismiss-scan').length, 2);
  const escape = { type: 'escape', label: 'Escape', kind: 'overlay' };
  const stayed = await dismissal(t, { choices: [escape], gone: false });
  const result = await stayed.call('browser_dismiss', { kind: 'overlay', choice: 'close' });
  assert.deepEqual(result.steps, [{ action: 'press', label: 'Escape', dispatched: true }]);
  assert.deepEqual([result.found, result.dismissed, result.verified], [true, false, false]);
  const interrupted = await dismissal(t, {
    choices: [{ type: 'reject', label: 'Reject all' }],
    receipt: { requiresDialog: true, dispatched: 'queued' },
  });
  const reply = await interrupted.call('browser_dismiss');
  assert.equal(reply.dismissed, false);
  assert.equal(reply.steps[0].dispatched, 'queued');
  assert.equal(
    interrupted.calls.some(({ kind }) => kind === 'dismiss-gone'),
    false,
  );
});

test('repeated preference controls stop instead of clicking a loop', async (t) => {
  const manage = { type: 'manage', label: 'Manage preferences' };
  const { call, finishReceipt } = await dismissal(t, { choices: [manage, manage] });
  const pending = call('browser_dismiss');
  await finishReceipt();
  const result = await pending;
  assert.equal(result.dismissed, false);
  assert.equal(result.steps.length, 1);
});

test('an unresolved overlay does not block a frame with usable consent controls', async (t) => {
  const { call, calls, child, finishReceipt } = await dismissal(t, {
    choices: [{ kind: 'overlay' }, { type: 'reject', label: 'Reject all' }],
    receipt: { dispatched: false },
  });
  await call('browser_dismiss');
  await finishReceipt();
  assert.deepEqual(
    calls.filter(({ kind }) => kind === 'dismiss-scan').map(({ documentId }) => documentId),
    ['root', child.documentId],
  );
  const other = await dismissal(t, { choices: [{ kind: 'overlay' }] });
  assert.equal((await other.call('browser_dismiss')).found, true);
  assert.equal(other.calls.filter(({ kind }) => kind === 'dismiss-scan').length, 2);
});

test('a decline reports optional switches that prevent or invalidate a save', async (t) => {
  const save = { type: 'save', label: 'Save preferences' };
  const leftOn = ['Social media'];
  const blocked = await dismissal(t, { choices: [save], receipt: { dispatched: false, leftOn } });
  const before = await blocked.call('browser_dismiss');
  assert.equal(before.verified, false);
  assert.deepEqual(before.leftOn, leftOn);
  const stayed = await dismissal(t, { choices: [save, { leftOn }], gone: false });
  const pending = stayed.call('browser_dismiss');
  await stayed.finishReceipt();
  const after = await pending;
  assert.equal(after.verified, false);
  assert.deepEqual(after.leftOn, leftOn);
  const locked = await dismissal(t, { choices: [save], receipt: { dispatched: true, leftOn } });
  const saving = locked.call('browser_dismiss');
  await locked.finishReceipt();
  const partial = await saving;
  assert.equal(partial.dismissed, true);
  assert.equal(partial.verified, false);
  assert.deepEqual(partial.leftOn, leftOn);
});

async function withBrokenChild(t, probe) {
  const choices = [{ kind: 'overlay' }, { type: 'reject', label: 'Reject all' }];
  const fixture = await dismissal(t, { choices });
  const { browser, child, state } = fixture;
  const run = browser.runInPage;
  state.frames.push({ ...child, frameId: 8, documentId: 'second-child' });
  browser.runInPage = async (tab, documentId, operation) => {
    if (operation.kind === 'dismiss-scan' && documentId === child.documentId) return probe();
    return run(tab, documentId, operation);
  };
  return fixture;
}

test('automatic dismissal skips a child which disappears but an explicit frame reports its error', async (t) => {
  const failure = new Error('Frame detached.');
  const { call, finishReceipt, child } = await withBrokenChild(t, () => {
    throw failure;
  });
  const pending = call('browser_dismiss');
  await finishReceipt();
  assert.equal((await pending).verified, true);
  await assert.rejects(call('browser_dismiss', { frameId: child.frameId }), failure);
});

test('a stalled dismissal frame times out and a cancellation still ends the call', async (t) => {
  const stalled = Promise.withResolvers();
  const { call, timers, finishReceipt, child } = await withBrokenChild(t, () => stalled.promise);
  const pending = call('browser_dismiss');
  await setImmediate();
  const [, expire] = [...timers].find(([timer]) => timer.delay === 3000);
  expire();
  await finishReceipt();
  assert.equal((await pending).verified, true);
  const controller = new AbortController();
  const canceled = assert.rejects(call('browser_dismiss', { frameId: child.frameId }, controller.signal), /Stopped/u);
  await setImmediate();
  controller.abort(new Error('Stopped'));
  await canceled;
  stalled.resolve({ found: false });
});

test('a regenerated switch cannot keep a dismissal running indefinitely', async (t) => {
  const toggle = { type: 'optional', label: 'Repeating switch', leftOn: ['Repeating switch'] };
  const { call, finishReceipt } = await dismissal(t, { choices: Array.from({ length: 15 }, () => toggle) });
  const pending = call('browser_dismiss');
  for (let step = 0; step < 12; step++) await finishReceipt();
  const result = await pending;
  assert.equal(result.steps.length, 12);
  assert.equal(result.dismissed, false);
  assert.deepEqual(result.leftOn, toggle.leftOn);
  assert.match(result.observed, /step limit/u);
});

test('Stop cancels dismissal while an embedded frame is stalled', async (t) => {
  const stalled = Promise.withResolvers();
  const { call, controller } = await withBrokenChild(t, () => stalled.promise);
  const stopped = assert.rejects(call('browser_dismiss'));
  await setImmediate();
  controller.stop();
  await stopped;
  stalled.resolve({ found: false });
});
