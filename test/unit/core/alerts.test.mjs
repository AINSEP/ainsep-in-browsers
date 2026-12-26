import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { openAlert } from '../../../src/core/alerts.js';
import { controllerFixture, origin, owner, tabId } from './controller/fixture.mjs';

function desktop(t, { shown = true } = {}) {
  return {
    allowed: async () => shown,
    show: t.mock.fn(async () => shown),
    clear: t.mock.fn(async () => {}),
  };
}
const calls = (fn) => fn.mock.calls.map(({ arguments: args }) => args);
const waitingId = `ainsep.handoff.${tabId}`;

async function alertsFixture(t, options) {
  const notifications = desktop(t, options);
  return { ...(await controllerFixture(t, { notifications })), notifications };
}

test('each request alerts the user with the step and the site until the wait ends', async (t) => {
  const { call, controller, panel, notifications } = await alertsFixture(t);
  const steps = [
    [{ reason: 'login' }, 'alertLoginStep'],
    [{ reason: 'verification' }, 'alertVerificationStep'],
    [{ reason: 'payment' }, 'alertOtherStep'],
    [{ reason: 'manual', instructions: 'Choose a seat.' }, 'Choose a seat.'],
  ];
  for (const [index, [request, step]] of steps.entries()) {
    await call('browser_handoff', { action: 'request', ...request });
    const title = { key: 'alertHandoffTitle', values: { agent: 'Fixture sidebar' } };
    const suffix = `\n${origin}`;
    const message = request.instructions ? step + suffix : { key: step, suffix };
    assert.deepEqual(calls(notifications.show)[index], [title, message, waitingId]);
    await setImmediate();
    assert.equal(notifications.clear.mock.callCount(), index, 'the alert stays while the tab waits');
    await controller.resumeHandoff(panel().handoffs[0].id, tabId);
    await setImmediate();
    assert.deepEqual(calls(notifications.clear)[index], [waitingId]);
  }
});

test('releasing the tab clears its alert and a failed clear is ignored', async (t) => {
  const { call, controller, notifications } = await alertsFixture(t);
  notifications.clear.mock.mockImplementation(async () => {
    throw new Error('The alert is gone');
  });
  await call('browser_handoff', { action: 'request', reason: 'login' });
  await setImmediate();
  controller.release(tabId);
  await setImmediate();
  assert.deepEqual(calls(notifications.clear), [[waitingId]]);
});

test('Take over shows no alert, because the user started it', async (t) => {
  const { controller, notifications } = await alertsFixture(t);
  await controller.takeOver(tabId);
  await setImmediate();
  assert.equal(notifications.show.mock.callCount(), 0);
});

test('a replaced tab moves its alert to the new tab', async (t) => {
  const { call, controller, notifications } = await alertsFixture(t);
  await call('browser_handoff', { action: 'request', reason: 'login' });
  await setImmediate();
  controller.tabClosed(tabId, 70);
  await setImmediate();
  assert.deepEqual(calls(notifications.clear), [[waitingId]]);
  assert.deepEqual(
    calls(notifications.show).map(([, , id]) => id),
    [waitingId, 'ainsep.handoff.70'],
  );
});

test('a request works without desktop alerts', async (t) => {
  const failing = desktop(t);
  failing.show.mock.mockImplementation(async () => {
    throw new Error('Alerts failed');
  });
  for (const notifications of [undefined, desktop(t, { shown: false }), failing]) {
    const { call, controller, panel } = await controllerFixture(t, { notifications });
    const { status } = await call('browser_handoff', { action: 'request', reason: 'login' });
    assert.equal(status, 'waiting_for_user');
    await controller.resumeHandoff(panel().handoffs[0].id, tabId);
    await setImmediate();
    assert.equal(notifications?.clear.mock.callCount() ?? 0, 0, 'there is no alert to clear');
  }
});

test('done tells the user once, for a tab or for the whole session', async (t) => {
  const { call, controller, notifications, panel } = await alertsFixture(t);
  const message = 'The report is saved.';
  assert.deepEqual(await call('browser_handoff', { action: 'done', message }), { status: 'done', alerted: true });
  assert.deepEqual(await controller.call(owner, 'browser_handoff', { args: { action: 'done', message } }), {
    status: 'done',
    alerted: true,
  });
  assert.deepEqual(calls(notifications.show), [
    [{ key: 'alertDoneTitle', values: { agent: 'Fixture sidebar' } }, message, `ainsep.done.${tabId}`],
    [{ key: 'alertDoneTitle', values: { agent: 'Fixture sidebar' } }, message, `ainsep.sidebar.current.${owner}`],
  ]);
  const [sessionActivity, tabActivity] = panel().activity;
  assert.equal(sessionActivity.site, undefined);
  assert.equal(tabActivity.site, 'fixture.test');
  assert.equal(tabActivity.copy.key, 'activityTaskDone');
  await assert.rejects(call('browser_handoff', { action: 'done', message, tabId: 99 }), /not shared/);
});

test('done says how to turn alerts on when none was shown', async (t) => {
  const { call, notifications } = await alertsFixture(t, { shown: false });
  const result = await call('browser_handoff', { action: 'done', message: 'The report is saved.' });
  assert.equal(result.alerted, false);
  assert.match(result.next, /tell the user yourself.*Enable alerts/);
  assert.equal(notifications.show.mock.callCount(), 1);
});

test('opening an alert focuses its tab and always removes the alert', async (t) => {
  const notifications = desktop(t);
  const browser = { focusTab: t.mock.fn(async () => {}) };
  await openAlert({ browser, notifications }, 'ainsep.done.31');
  browser.focusTab.mock.mockImplementation(async () => {
    throw new Error('No tab with id: 32');
  });
  await openAlert({ browser, notifications }, 'ainsep.handoff.32');
  await openAlert({ browser, notifications }, 'ainsep.done.agent-session');
  await openAlert({ browser, notifications }, 'scheduled-check');
  assert.deepEqual(calls(browser.focusTab), [[31], [32]]);
  assert.deepEqual(calls(notifications.clear), [
    ['ainsep.done.31'],
    ['ainsep.handoff.32'],
    ['ainsep.done.agent-session'],
    ['scheduled-check'],
  ]);
});

test('an alert without a tab opens the issuing window’s sidebar after a restart', async (t) => {
  const notifications = desktop(t);
  const { controller } = await controllerFixture(t, {
    notifications,
    browser: { activeTab: async () => ({ windowId: 42 }) },
  });
  await controller.call(owner, 'browser_handoff', { args: { action: 'done', message: 'The report is saved.' } });
  const [, , id] = calls(notifications.show)[0];
  const ui = { openAlertSidebar: t.mock.fn(async () => {}) };
  await openAlert({ ui, browser: {}, notifications }, id);
  assert.deepEqual(calls(ui.openAlertSidebar), [[42]]);
  assert.deepEqual(calls(notifications.clear), [[id]]);
  await openAlert({ ui, browser: {}, notifications }, 'ainsep.sidebar.current.scheduled-check');
  assert.deepEqual(calls(ui.openAlertSidebar).at(-1), [undefined]);
});

test('a window lookup or refused notification does not make a task fail', async (t) => {
  const notifications = desktop(t);
  const { controller } = await controllerFixture(t, {
    notifications,
    browser: {
      activeTab: async () => {
        throw new Error('No window');
      },
    },
  });
  notifications.show.mock.mockImplementation(async () => {
    throw new Error('Notifications unavailable');
  });
  const { alerted } = await controller.call(owner, 'browser_handoff', {
    args: { action: 'done', message: 'Finished' },
  });
  assert.equal(alerted, false);
  assert.equal(calls(notifications.show)[0][2], `ainsep.sidebar.current.${owner}`);
});
