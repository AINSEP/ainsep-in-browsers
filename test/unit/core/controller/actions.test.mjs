import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { actionActivityKeys, actionNames } from '../../../../src/core/controller/actions.js';
import english from '../../../../src/core/locales/en.json' with { type: 'json' };
import { childRef, controllerFixture, origin, ref, owner, tabId } from './fixture.mjs';

function actionPage(browser, t, { role = 'textbox', inspect = {} } = {}) {
  const original = browser.runInPage;
  const state = { response: { dispatched: true } };
  const execute = t.mock.fn(async (id, documentId, input) => {
    switch (input.kind) {
      case 'inspect':
        return { role, label: 'Fixture', signature: 'fingerprint', ...inspect };
      case 'act':
        if (state.error) throw state.error;
        return state.response;
      case 'scroll-inspect':
        return { label: 'Fixture pane' };
      case 'scroll':
        return { dispatched: true };
      default:
        return original(id, documentId, input);
    }
  });
  browser.runInPage = execute;
  return { execute, state };
}

async function replaceGrantBeforeDispatch({ browser, share, controller, panel }) {
  const [review] = panel().approvals;
  const oldAccess = browser.hasAccess;
  const locked = Promise.withResolvers();
  const checking = Promise.withResolvers();
  browser.hasAccess = () => {
    checking.resolve();
    return locked.promise;
  };
  const sharing = share();
  await checking.promise;
  locked.resolve(true);
  controller.finishApproval(review.id, true);
  await sharing;
  browser.hasAccess = oldAccess;
}

test('DOM action review describes long text, select, press and an unchecked box accurately', async (t) => {
  const changes = [];
  const { browser, call, approve, tab, root, finishReceipt, panel } = await controllerFixture(
    t,
    {},
    {
      onOperation: (entry) => changes.push(entry),
    },
  );
  const { execute } = actionPage(browser, t);
  await call('browser_snapshot');
  const actions = [
    ['browser_type', { text: 'a'.repeat(181) }, `Replace text in textbox “Fixture” with “${'a'.repeat(180)}…”`],
    [
      'browser_type',
      { text: '<b>Note</b>', append: true, format: 'html' },
      'Add “<b>Note</b>” to the end of textbox “Fixture”',
    ],
    ['browser_select', { label: 'Basic' }, 'Select “Basic” in textbox “Fixture”'],
    ['browser_select', { labels: ['North', 'South'] }, 'Select “North”, “South” in textbox “Fixture”'],
    ['browser_select', { labels: [] }, 'Clear the selection in textbox “Fixture”'],
    ['browser_press', { key: 'Enter' }, 'Press Enter on textbox “Fixture”'],
    ['browser_check', { checked: false }, 'Uncheck textbox “Fixture”'],
  ];
  for (const [name, input, description] of actions) {
    const pending = call(name, { ref, ...input });
    assert.equal((await approve()).description, description, 'describe the exact approved operation');
    await finishReceipt();
    assert.equal((await pending).dispatched, true, 'dispatch the confirmed action');
  }
  assert.deepEqual(
    changes.map(({ action }) => action),
    ['type', 'select'],
    'record only replayable operations',
  );
  const added = execute.mock.calls.map(({ arguments: [, , input] }) => input).filter(({ append }) => append);
  assert.deepEqual(
    added.map(({ kind, format }) => [kind, format]),
    [
      ['inspect', 'html'],
      ['act', 'html'],
    ],
    'send how to write the text to the check and to the action',
  );
  const sets = execute.mock.calls.map(({ arguments: [, , input] }) => input).filter(({ labels }) => labels);
  assert.deepEqual(
    sets.map(({ kind, labels }) => [kind, labels]),
    [
      ['inspect', ['North', 'South']],
      ['act', ['North', 'South']],
      ['inspect', []],
      ['act', []],
    ],
    'send the whole requested set to the check and to the action',
  );
  for (const suffix of ['?private=1', '#private']) {
    tab.url = origin + '/start' + suffix;
    root.url = tab.url;
    const pending = call('browser_click', { ref });
    await approve();
    await finishReceipt();
    await pending;
  }
  assert.deepEqual(
    changes.slice(2).map(({ path }) => path),
    ['/start?private=1', '/start#private'],
    'record the whole address of the page acted on',
  );
  const recorded = new Map(panel().activity.map(({ copy, site }) => [copy.key, site]));
  for (const key of ['activityClick', 'activityType', 'activitySelect', 'activityPress', 'activityCheck'])
    assert.equal(recorded.get(key), 'fixture.test', `recent activity saves the site for ${key}`);
});

test('each page action has a whole activity sentence alongside its site line', () => {
  assert.deepEqual(Object.keys(actionActivityKeys).sort(), Object.values(actionNames).sort());
  for (const key of Object.values(actionActivityKeys))
    assert.ok(english[key].endsWith('.') && !english[key].includes('{origin}'), key);
});

test('a hash change reported only by tabChanged completes a link click receipt', async (t) => {
  const { browser, call, approve, controller, tab, timers } = await controllerFixture(t);
  actionPage(browser, t, { role: 'link' });
  await call('browser_snapshot');
  const pending = call('browser_click', { ref });
  await approve();
  await setImmediate();
  const initial = tab.url;
  tab.url += '#details';
  controller.tabChanged(tabId, { url: tab.url });
  assert.equal(timers.size, 0, 'the URL update finishes the link watch before it expires');
  const receipt = await pending;
  assert.equal(receipt.navigated, true);
  assert.equal(receipt.url, initial, 'keep the fragment out of the receipt');
});

test('a pushState change completes a click receipt while the browser reports the tab as loading', async (t) => {
  const { browser, call, approve, controller, tab } = await controllerFixture(t);
  actionPage(browser, t, { role: 'button' });
  await call('browser_snapshot');
  const pending = call('browser_click', { ref });
  await approve();
  await setImmediate();
  tab.url = origin + '/pushed';
  // Chrome reports loading for same-document changes too, and no commit follows them.
  controller.tabChanged(tabId, { status: 'loading', url: tab.url });
  const receipt = await pending;
  assert.equal(receipt.navigated, true);
  assert.equal(receipt.url, tab.url);
});

test('a click receipt reports a page-opened child tab that stays unshared until adopted', async (t) => {
  const { browser, controller, call, approve, tab } = await controllerFixture(t);
  const childId = tabId + 1;
  const childUrl = origin + '/child';
  const child = { id: childId, url: childUrl, windowId: 1 };
  const read = browser.tab;
  browser.tab = async (id) => (id === childId ? child : read(id));
  actionPage(browser, t, { role: 'button' });
  await call('browser_snapshot');
  const pending = call('browser_click', { ref });
  await approve();
  await setImmediate();
  controller.popupOpened({ openerTabId: tabId, tabId: childId });
  const receipt = await pending;
  assert.equal(receipt.childTabId, childId);
  assert.equal(receipt.navigated, undefined, 'a child tab is not a same-tab commit');
  assert.deepEqual((await call('browser_tab', { action: 'list_popups' })).popups, [
    { tabId: childId, url: childUrl, windowId: 1, shared: false },
  ]);
  assert.deepEqual(await call('browser_tab', { action: 'adopt_popup', popupTabId: childId }), {
    tabId: childId,
    url: childUrl,
    shared: true,
  });
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [
    { tabId, url: tab.url },
    { tabId: childId, url: childUrl },
  ]);
});

test('a click receipt waits for the committed destination and ignores unrelated child tabs', async (t) => {
  const { controller, browser, call, approve, timers } = await controllerFixture(t);
  actionPage(browser, t, { role: 'button' });
  await call('browser_snapshot');
  const pending = call('browser_click', { ref });
  await approve();
  await setImmediate();
  controller.popupOpened({ openerTabId: tabId + 1, tabId: tabId + 2 });
  assert.equal(timers.size, 1, 'a child tab of another opener leaves the receipt waiting');
  controller.frameChanged({ tabId, frameId: 0, documentId: 'next', url: origin + '/destination' });
  const receipt = await pending;
  assert.equal(receipt.navigated, true);
  assert.equal(receipt.url, origin + '/destination');
  assert.equal(receipt.childTabId, undefined);
});

test('DOM actions preserve structured page failures and reject stale approvals', async (t) => {
  const env = await controllerFixture(t);
  const { controller, browser, call, approve, panel } = env;
  const page = actionPage(browser, t);
  await call('browser_snapshot');
  page.state.error = Object.assign(new Error('The approved control changed.'), { name: 'PageOperationError' });
  const refused = assert.rejects(
    call('browser_click', { ref }),
    page.state.error,
    'return the exact page operation error',
  );
  await approve();
  await refused;
  page.state.error = undefined;

  for (const invalidation of ['refs', 'transfer', 'abort']) {
    const abort = new AbortController();
    const rejection = assert.rejects(
      call('browser_click', { ref }, abort.signal),
      expectedInvalidation(invalidation),
      'recheck the approved state immediately before dispatch',
    );
    await setImmediate();
    if (invalidation === 'transfer') {
      await replaceGrantBeforeDispatch(env);
    } else {
      const [review] = panel().approvals;
      controller.finishApproval(review.id, true);
      if (invalidation === 'refs') controller.frameChanged({ tabId, frameId: 0, documentId: 'root' });
      if (invalidation === 'abort') abort.abort();
    }
    await rejection;
    await call('browser_snapshot');
  }
  assert.equal(
    page.execute.mock.calls.filter(({ arguments: args }) => args[2].kind === 'act').length,
    1,
    'dispatch no stale approvals',
  );
});

test('scroll, history, navigation and tab management decline without browser side effects', async (t) => {
  const { browser, call, approve, child, root, tab } = await controllerFixture(t);
  const page = actionPage(browser, t);
  const navigate = t.mock.fn();
  const reload = t.mock.fn();
  const focus = t.mock.fn();
  Object.assign(browser, { navigate, reload, focusTab: focus });
  const commands = [
    ['browser_scroll', { direction: 'down' }, 'Scrolling declined, cancelled, or timed out.'],
    ['browser_history', { direction: 'reload' }, 'Navigation declined, cancelled, or timed out.'],
    ['browser_navigate', { url: origin + '/next' }, 'Navigation declined, cancelled, or timed out.'],
    ['browser_tab', { action: 'focus' }, 'Tab action declined or cancelled.'],
  ];
  for (const [name, input, message] of commands) {
    const rejected = assert.rejects(call(name, input), { message }, 'reject a declined request');
    const review = await approve(false);
    if (name === 'browser_history') assert.equal(review.description, 'Reload ' + root.url, 'review the reload URL');
    await rejected;
  }
  assert.equal(navigate.mock.callCount(), 0, 'do not navigate after decline');
  assert.equal(reload.mock.callCount(), 0, 'do not reload after decline');
  assert.equal(focus.mock.callCount(), 0, 'do not focus a tab after decline');
  assert.ok(
    page.execute.mock.calls.every(({ arguments: args }) => args[2].kind.endsWith('-inspect')),
    'run only inspection probes for declined actions',
  );

  await call('browser_snapshot');
  const scroll = call('browser_scroll', { direction: 'down', ref: childRef });
  assert.equal(
    (await approve()).description,
    'Scroll Fixture pane down by 700 pixels',
    'use the default scroll distance',
  );
  await scroll;
  assert.equal(page.execute.mock.calls.at(-1).arguments[1], child.documentId, 'dispatch scroll in the approved frame');
  const reveal = call('browser_scroll', { ref: childRef });
  assert.equal((await approve()).description, 'Scroll to an element Fixture pane');
  await reveal;
  assert.equal(tab.url, root.url, 'keep the original location');
});

test('navigation and tab changes reject modified locations or grants after approval', async (t) => {
  const env = await controllerFixture(t);
  const { browser, tab, call, approve } = env;
  browser.navigate = () => assert.fail('Unexpected navigation');
  browser.focusTab = () => assert.fail('Unexpected focus');
  for (const [name, input, message] of [
    ['browser_navigate', { url: origin + '/next' }, /changed before navigation/],
    ['browser_tab', { action: 'focus' }, /shared tab changed/],
  ]) {
    const gate = Promise.withResolvers();
    const read = browser.tab;
    const result = assert.rejects(call(name, input), message, 'reject an approval for the old address');
    await setImmediate();
    browser.tab = () => gate.promise;
    await approve();
    const prior = tab.url;
    tab.url = origin + '/changed';
    gate.resolve(tab);
    await result;
    tab.url = prior;
    browser.tab = read;
  }

  const action = assert.rejects(
    call('browser_navigate', { url: origin + '/next' }),
    /changed before navigation/,
    'reject an approval from a previous grant',
  );
  await setImmediate();
  await replaceGrantBeforeDispatch(env);
  await action;

  const changedTab = assert.rejects(
    call('browser_tab', { action: 'focus' }),
    /shared tab changed/,
    'reject a tab change approved against an old grant',
  );
  await setImmediate();
  await replaceGrantBeforeDispatch(env);
  await changedTab;
});

test('approved same-origin navigation is recorded for replay with its query and fragment', async (t) => {
  const operations = [];
  const { browser, call, approve } = await controllerFixture(t, {}, { onOperation: (entry) => operations.push(entry) });
  const navigate = t.mock.fn();
  browser.navigate = navigate;
  for (const url of [origin + '/next?private=1', origin + '/next#private']) {
    const action = call('browser_navigate', { url });
    await approve();
    assert.equal((await action).dispatched, true, 'dispatch an approved same-origin navigation');
    assert.deepEqual(navigate.mock.calls.at(-1).arguments, [tabId, url], 'navigate to the approved full address');
  }
  assert.deepEqual(
    operations.map(({ path }) => path),
    ['/next?private=1', '/next#private'],
    'record the whole address, so a replay opens the same page',
  );
  await assert.rejects(
    call('browser_navigate', { url: 'chrome://settings' }),
    { message: 'Navigation needs a page the browser allows.' },
    'reject a page the browser keeps extensions out of',
  );
});

test('a newly opened tab stays unshared if parent identity changes during lookup', async (t) => {
  const { controller, browser, call, approve, root } = await controllerFixture(t);
  const id = tabId + 1;
  browser.openTab = async () => ({ id });
  const read = browser.tab;
  browser.tab = async (tab) => {
    if (tab !== id) return read(tab);
    controller.frameChanged({ tabId, frameId: 0, documentId: root.documentId });
    return { id, url: origin + '/child', status: 'complete' };
  };
  const opened = call('browser_tab', { action: 'open', url: origin + '/child' });
  await approve();
  assert.equal((await opened).shared, false, 'stop before committing a child for an invalidated parent');
  await assert.rejects(
    call('browser_tab', { action: 'open', url: 'chrome://settings' }),
    { message: 'New tabs must open a page the browser allows.' },
    'reject a child destination the browser keeps extensions out of',
  );
});

test('an opened tab stays unshared if Stop or caller cancellation wins before polling', async (t) => {
  const { controller, browser, call, approve, share } = await controllerFixture(t);
  const read = browser.tab;
  browser.tab = (id) => {
    assert.equal(id, tabId, 'avoid polling a child after cancellation or Stop');
    return read(id);
  };
  const url = origin + '/child';
  for (const halt of ['stop', 'abort']) {
    const abort = new AbortController();
    browser.openTab = async () => {
      if (halt === 'stop') controller.stop();
      else abort.abort();
      return { id: tabId + 1 };
    };
    const result = call('browser_tab', { action: 'open', url }, abort.signal);
    await approve();
    assert.equal((await result).shared, false, 'report the already opened child without committing a grant');
    await share();
  }
});

function expectedInvalidation(reason) {
  return reason === 'abort' ? { name: 'AbortError' } : /changed before the action/;
}

test('a click on a destinationless control still watches page-started downloads', async (t) => {
  const stop = t.mock.fn();
  const finish = t.mock.fn(async () => ({}));
  const watchStartedDownload = t.mock.fn(() => ({ finish, stop }));
  const { browser, call, approve, finishReceipt } = await controllerFixture(t, { files: { watchStartedDownload } });
  actionPage(browser, t, { role: 'button' });
  await call('browser_snapshot');
  const pending = call('browser_click', { ref });
  await approve();
  await finishReceipt();
  await pending;
  const [scope] = watchStartedDownload.mock.calls[0].arguments;
  assert.deepEqual(
    { destination: scope.destination, origin: scope.origin },
    { destination: undefined, origin },
    'watch a control without a resolved destination',
  );
  assert.equal(finish.mock.callCount(), 1, 'wait for the started download once');
  assert.equal(stop.mock.callCount(), 1, 'stop the watch after the receipt');
});

test('a click reports a page-started download that belongs to the approved action', async (t) => {
  const stop = t.mock.fn();
  const finish = t.mock.fn(async () => ({
    download: { downloadId: 11, path: '/fixture/report.csv', filename: 'report.csv', bytes: 9 },
  }));
  const watchStartedDownload = t.mock.fn(() => ({ finish, stop }));
  const { browser, call, approve, timers } = await controllerFixture(t, {
    files: { watchStartedDownload },
  });
  actionPage(browser, t, { role: 'link', inspect: { destination: origin + '/report' } });
  await call('browser_snapshot');
  const pending = call('browser_click', { ref });
  await approve();
  await setImmediate();
  const [timer] = [...timers.keys()].filter(({ delay }) => delay === 500);
  timers.get(timer)();
  assert.deepEqual((await pending).download, {
    downloadId: 11,
    path: '/fixture/report.csv',
    filename: 'report.csv',
    bytes: 9,
  });
  const [scope] = watchStartedDownload.mock.calls[0].arguments;
  assert.deepEqual(
    { destination: scope.destination, origin: scope.origin },
    { destination: origin + '/report', origin },
    'watch only the approved site and resolved destination',
  );
  assert.equal(finish.mock.callCount(), 1, 'wait for the started download once');
  assert.equal(stop.mock.callCount(), 1, 'stop the watch after the receipt');
});
