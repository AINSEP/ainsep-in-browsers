import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { authState, shouldResumeHandoff } from '../../../../src/core/controller/handoff.js';
import { childRef, controllerFixture, owner, ref, tabId } from './fixture.mjs';

const status = { ready: { tabId, status: 'ready' }, waiting: { tabId, status: 'waiting_for_user' } };

test('handoff waits for Continue without losing the owning tab', async (t) => {
  const { call, controller, panel } = await controllerFixture(t);
  assert.deepEqual(await call('browser_handoff', { action: 'wait' }), status.ready);
  await controller.takeOver(tabId);
  await assert.rejects(call('browser_snapshot'), /waiting for you to resume/);
  const abort = new AbortController();
  const cancelled = assert.rejects(call('browser_handoff', { action: 'wait' }, abort.signal), /client cancelled/);
  const waiting = call('browser_handoff', { action: 'wait' });
  await setImmediate();
  abort.abort(new Error('client cancelled'));
  await cancelled;
  assert.deepEqual(await call('browser_handoff', { action: 'status' }), status.waiting);
  await controller.resumeHandoff(panel().handoffs[0].id, tabId);
  assert.deepEqual(await waiting, status.ready);
  assert.deepEqual(
    (await call('browser_snapshot')).frames.map(({ frameId, elements }) => ({
      frameId,
      elements,
    })),
    [
      { frameId: 0, elements: [{ ref, role: 'textbox', label: 'Fixture' }] },
      { frameId: 3, elements: [{ ref: childRef, role: 'textbox', label: 'Fixture' }] },
    ],
  );
  assert.deepEqual(panel().handoffs, []);
});

test('a released tab rejects the handoff waiter and cannot be taken over', async (t) => {
  const { call, controller } = await controllerFixture(t);
  await controller.takeOver(tabId);
  const pending = assert.rejects(call('browser_handoff', { action: 'wait' }), /released during handoff/);
  await setImmediate();
  controller.release(tabId);
  await pending;
  await assert.rejects(controller.takeOver(tabId), /not shared/);
});

test('login waits across document changes until the new page clears the challenge', async (t) => {
  const focusTab = t.mock.fn(async () => {});
  const { browser, call, controller, panel, root, tab } = await controllerFixture(t, { browser: { focusTab } });
  const previous = browser.runInPage;
  let observed = { challenge: true, signedIn: false };
  browser.runInPage = async (...args) => {
    if (args.at(-1).kind === 'auth-state') return observed;
    return previous(...args);
  };
  await call('browser_snapshot');
  await call('browser_handoff', { action: 'request', reason: 'login' });
  assert.equal(focusTab.mock.callCount(), 1);
  const waiting = call('browser_handoff', { action: 'wait' });
  assert.equal(panel().handoffs.length, 1);

  await controller.completeHandoffAfterNavigation({ ...root, tabId, frameId: 8 });
  await controller.completeHandoffAfterNavigation({ ...root, tabId });
  assert.equal(panel().handoffs.length, 1);
  tab.url = 'https://fixture.test/sign-in';
  Object.assign(root, { url: tab.url, documentId: 'another-challenge' });
  controller.frameChanged({ ...root, tabId });
  await controller.completeHandoffAfterNavigation({ ...root, tabId });
  assert.equal(panel().handoffs.length, 1);

  tab.url = 'https://fixture.test/account';
  Object.assign(root, { url: tab.url, documentId: 'account' });
  observed = { challenge: false, signedIn: true };
  await controller.completeHandoffAfterNavigation({ ...root, tabId });
  assert.deepEqual(await waiting, status.ready);
  assert.equal(panel().handoffs.length, 0);
  await assert.rejects(call('browser_element', { ref }), /Stale/);
});

test('navigation probes ignore errors, absent frames, and obsolete completion events', async (t) => {
  const { browser, call, controller, panel, root, tab, state } = await controllerFixture(t);
  const focusTab = t.mock.fn(async () => {
    throw new Error('Tab hidden');
  });
  browser.focusTab = focusTab;
  browser.runInPage = async () => {
    throw new Error('Page replaced');
  };
  await call('browser_handoff', { action: 'request', reason: 'verification' });
  assert.deepEqual(
    focusTab.mock.calls.map(({ arguments: args }) => args),
    [[tabId]],
  );
  await controller.completeHandoffAfterNavigation({ ...root, tabId });
  assert.equal(panel().handoffs.length, 1);
  state.frames = null;
  await controller.completeHandoffAfterNavigation({ ...root, tabId });
  assert.equal(await authState(browser, tabId, new URL(tab.url)), undefined);
  await controller.resumeHandoff(panel().handoffs[0].id, tabId);
  await controller.completeHandoffAfterNavigation({ ...root, tabId });
  assert.equal(panel().handoffs.length, 0);

  const current = { documentId: 'signed', signedIn: false, challenge: false };
  assert.equal(shouldResumeHandoff({ challenge: true }, current, { documentId: 'obsolete' }), false);
  assert.equal(shouldResumeHandoff({ documentId: 'signed' }, current, { documentId: 'signed' }), false);
  assert.equal(shouldResumeHandoff(undefined, current, { documentId: 'signed', reason: 'verification' }), undefined);
  assert.equal(
    shouldResumeHandoff({ challenge: true }, current, { documentId: 'signed', reason: 'verification' }),
    true,
  );
  assert.equal(shouldResumeHandoff({ challenge: true }, current, { documentId: 'signed', reason: 'login' }), false);
  assert.equal(shouldResumeHandoff(undefined, { ...current, signedIn: true }, { documentId: 'signed' }), true);
  assert.equal(shouldResumeHandoff(undefined, { ...current, challenge: true }, { documentId: 'signed' }), false);
});

test('recording scope stays with its owner and closes while the user has control', async (t) => {
  const { controller } = await controllerFixture(t);
  await assert.rejects(controller.visualScope(tabId, 'other'), /not shared/);
  const scope = await controller.visualScope(tabId, owner);
  await controller.takeOver(tabId);
  await assert.rejects(scope.check(), /recorded tab navigated or was released/);
  await assert.rejects(controller.visualScope(tabId, owner), /user has control/);
  controller.release(tabId);
  await assert.rejects(controller.visualScope(tabId, owner), /Share this tab/);
});

test('an agent ends the handoff it asked for, and a take-over stays with the person', async (t) => {
  const { call, controller, panel } = await controllerFixture(t);
  assert.deepEqual(await call('browser_handoff', { action: 'resume' }), status.ready);
  await call('browser_handoff', { action: 'request', reason: 'manual' });
  const waiting = call('browser_handoff', { action: 'wait' });
  await setImmediate();
  assert.deepEqual(await call('browser_handoff', { action: 'resume' }), status.ready);
  assert.deepEqual(await waiting, status.ready);
  assert.deepEqual(panel().handoffs, []);
  await controller.takeOver(tabId);
  await assert.rejects(call('browser_handoff', { action: 'resume' }), /user took over/);
  assert.deepEqual(await call('browser_handoff', { action: 'status' }), status.waiting);
});
