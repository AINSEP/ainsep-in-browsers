import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';

const destination = origin + '/next';
const accepted = {
  tabId,
  dispatched: true,
  observed: 'The browser accepted the navigation. Take a snapshot after it loads.',
};
const prompted = {
  tabId,
  dispatched: 'queued',
  requiresDialog: true,
  observed:
    'The browser is asking whether to leave this page, because changes may not be saved. Use browser_dialog to accept and leave, or dismiss and stay.',
};

async function leavingFixture(t, { watchable = true } = {}) {
  const opened = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const opening = { result: opened.promise, ended: ended.promise, close: t.mock.fn() };
  const watched = [];
  const dialogs = {
    observed: () => undefined,
    opening: () => (watchable ? opening : undefined),
    stop: t.mock.fn(),
    async watchLeaving(scope) {
      watched.push(scope);
      if (!watchable) throw new Error('Another debugger is attached');
    },
  };
  const operations = [];
  const browser = {
    navigate: t.mock.fn(async () => {}),
    reload: t.mock.fn(async () => {}),
    closeTab: t.mock.fn(async () => {}),
  };
  const env = await controllerFixture(
    t,
    { dialogs, browser },
    { reviewActions: false, onOperation: (entry) => operations.push(entry) },
  );
  return { ...env, dialogs, opening, opened, ended, watched, operations };
}

function promptTimers({ timers }) {
  return [...timers].filter(([{ delay }]) => delay === 1000).map(([, expire]) => expire);
}

test('a leave prompt answers a navigation, reload or close instead of leaving it unexplained', async (t) => {
  for (const [name, args, method] of [
    ['browser_navigate', { url: destination }, 'navigate'],
    ['browser_history', { direction: 'reload' }, 'reload'],
    ['browser_tab', { action: 'close' }, 'closeTab'],
  ]) {
    const env = await leavingFixture(t);
    // Chrome does not answer a close until the prompt does.
    if (method === 'closeTab') env.browser.closeTab = t.mock.fn(() => new Promise(() => {}));
    const leaving = env.call(name, args);
    await setImmediate();
    assert.equal(env.browser[method].mock.callCount(), 1, `${name} did not leave the page.`);
    env.opened.resolve();
    assert.deepEqual(await leaving, prompted);
    assert.equal(env.watched[0].documentId, env.root.documentId, 'watch the page that is being left');
    assert.equal(env.opening.close.mock.callCount(), 1);
    assert.equal(env.dialogs.stop.mock.callCount(), 0, 'keep the watch that can answer the prompt');
    assert.deepEqual(env.operations, []);
    assert.equal(
      (await env.controller.call(owner, 'browser_list_tabs')).tabs.length,
      1,
      'the page stays shared while it asks',
    );
  }
});

test('leaving without a prompt keeps the ordinary receipts', async (t) => {
  const committed = await leavingFixture(t);
  const navigating = committed.call('browser_navigate', { url: destination });
  await setImmediate();
  assert.equal(promptTimers(committed).length, 1);
  committed.ended.resolve();
  assert.deepEqual(await navigating, accepted);
  assert.equal(promptTimers(committed).length, 0, 'the commit ends the wait for a prompt');
  assert.equal(committed.operations.length, 1);

  const slow = await leavingFixture(t);
  const reloading = slow.call('browser_history', { direction: 'reload' });
  await setImmediate();
  for (const expire of promptTimers(slow)) expire();
  assert.deepEqual(await reloading, accepted);
  assert.equal(slow.dialogs.stop.mock.callCount(), 0, 'a late prompt can still be answered');

  const closed = await leavingFixture(t);
  closed.ended.resolve();
  assert.deepEqual(await closed.call('browser_tab', { action: 'close' }), { tabId, disposed: true });
});

test('a page that cannot be watched is still left', async (t) => {
  const { call, browser, watched } = await leavingFixture(t, { watchable: false });
  assert.deepEqual(await call('browser_navigate', { url: destination }), accepted);
  assert.equal(watched.length, 1);
  assert.equal(browser.navigate.mock.callCount(), 1);
});

test('a refused navigation ends the watch it started', async (t) => {
  const { call, browser, dialogs, opening } = await leavingFixture(t);
  browser.navigate = async () => {
    throw new Error('Navigation refused');
  };
  await assert.rejects(call('browser_navigate', { url: destination }), /Navigation refused/);
  assert.deepEqual(
    dialogs.stop.mock.calls.map(({ arguments: args }) => args),
    [[tabId]],
  );
  assert.equal(opening.close.mock.callCount(), 1);
});

test('a close rechecks the grant and cancellation after arming the leave watcher', async (t) => {
  for (const change of ['release', 'replace', 'regrant', 'cancel']) {
    const { browser, call, controller, dialogs, ended, share } = await leavingFixture(t);
    const abort = new AbortController();
    ended.resolve();
    dialogs.watchLeaving = async () => {
      if (change === 'cancel') abort.abort(new Error('Close cancelled'));
      else controller.release(tabId);
      if (change === 'regrant') await share();
      if (change === 'replace') {
        controller.connect('agent:next', 'Next session');
        await share({ owner: 'agent:next', panel: 'agent:next' });
      }
    };
    await assert.rejects(
      call('browser_tab', { action: 'close' }, abort.signal),
      /not shared|The tab was released|Close cancelled/,
    );
    assert.equal(browser.closeTab.mock.callCount(), 0);
  }
});

test('finishing a close releases only the grant that started it', async (t) => {
  const { browser, call, controller, ended, share } = await leavingFixture(t);
  browser.closeTab = async () => {
    controller.release(tabId);
    await share();
  };
  ended.resolve();
  assert.deepEqual(await call('browser_tab', { action: 'close' }), { tabId, disposed: true });
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: origin + '/start' }]);
});
