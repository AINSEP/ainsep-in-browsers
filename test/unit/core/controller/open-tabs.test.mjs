import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, owner, runTimers, tabId } from './fixture.mjs';

const agent = 'agent:one';
const peer = 'agent:two';

async function openTabsFixture(t, extra = []) {
  const reloads = [];
  const env = await controllerFixture(t, { browser: { reload: async (id) => void reloads.push(id) } });
  const open = [
    { ...env.tab, title: 'Shared fixture', windowId: 1, lastAccessed: 5 },
    {
      id: 20,
      title: 'Quarterly\nReport',
      url: 'https://docs.test/report?key=1#top',
      windowId: 1,
      lastAccessed: 9,
      active: true,
    },
    { id: 21, title: 'Mail', url: 'https://mail.test/inbox', windowId: 2, active: true },
    { id: 22, title: 'Settings', url: 'about:preferences', windowId: 2, lastAccessed: 99 },
    { id: 23, windowId: 2, lastAccessed: 98 },
    ...extra,
  ];
  env.browser.openTabs = async () => open;
  env.browser.activeTab = async () => open[1];
  env.browser.tab = async (id) => {
    const tab = open.find((entry) => entry.id === id);
    if (!tab) throw new Error(`No tab with id: ${id}.`);
    return tab;
  };
  env.controller.connect(agent, 'First agent');
  env.controller.connect(peer, 'Second agent');
  const as = (session) => (name, args) => env.controller.call(session, name, { args });
  return { ...env, open, reloads, one: as(agent), two: as(peer) };
}

test('an agent lists every open web tab with who uses it', async (t) => {
  const { one, two } = await openTabsFixture(t);
  await two('browser_request_tab', { tabId: 21 });
  const { sessionKey } = await one('browser_request_tab', { tabId: 20 });
  assert.deepEqual(await one('browser_list_tabs', { all: true }), {
    tabs: [
      {
        tabId: 20,
        title: 'Quarterly\nReport',
        url: 'https://docs.test/report?key=1#top',
        windowId: 1,
        active: true,
        shared: true,
      },
      { tabId, title: 'Shared fixture', url: origin + '/start', windowId: 1, sharedWith: 'Fixture sidebar' },
      { tabId: 21, title: 'Mail', url: 'https://mail.test/inbox', windowId: 2, sharedWith: 'Second agent' },
    ],
    paused: false,
    untrustedPageContent: true,
    sessionKey,
  });
  assert.deepEqual(
    await one('browser_list_tabs', { all: false }),
    { tabs: [{ tabId: 20, url: 'https://docs.test/report?key=1#top' }], paused: false, sessionKey },
    'the plain list still holds only shared tabs',
  );
});

test('a query finds open tabs by every word in the title or address', async (t) => {
  const { one } = await openTabsFixture(t);
  const found = async (query) => (await one('browser_list_tabs', { query })).tabs.map((tab) => tab.tabId);
  assert.deepEqual(await found('  REPORT   docs.test '), [20]);
  assert.deepEqual(await found('quarterly report'), [20], 'a line break in the title separates words');
  assert.deepEqual(await found('key=1'), [20], 'the whole address is searched');
  assert.deepEqual(await found('report mail'), []);
});

test('a long list says how many tabs are left and pages through them', async (t) => {
  const extra = Array.from({ length: 210 }, (_, index) => ({
    id: 100 + index,
    url: `https://many.test/${index}`,
    windowId: 3,
  }));
  const { one } = await openTabsFixture(t, extra);
  const listed = await one('browser_list_tabs', { all: true });
  assert.equal(listed.tabs.length, 200);
  assert.equal(listed.omitted, 13);
  assert.equal(listed.nextOffset, 200);
  assert.match(listed.next, /query/);
  assert.equal(listed.tabs.at(-1).title, '', 'an untitled tab is still listed');
  const last = await one('browser_list_tabs', { offset: listed.nextOffset });
  assert.equal(last.tabs.length, 13);
  assert.equal(last.nextOffset, undefined);
});

test('only the active tab in the focused window is marked and placed first', async (t) => {
  const { one, open, browser } = await openTabsFixture(t);
  browser.activeTab = async () => open[2];
  const { tabs } = await one('browser_list_tabs', { all: true });
  assert.equal(tabs[0].tabId, 21);
  assert.deepEqual(
    tabs.filter(({ active }) => active).map(({ tabId }) => tabId),
    [21],
  );
  browser.activeTab = async () => {
    throw new Error('Window closed');
  };
  const unmarked = await one('browser_list_tabs', { all: true });
  assert.ok(unmarked.tabs.every(({ active }) => !active));
});

test('a sidebar session taking an open tab does not activate it', async (t) => {
  const { browser, controller } = await openTabsFixture(t);
  const activate = t.mock.fn(async () => {});
  browser.activateTab = activate;
  const taken = await controller.call(owner, 'browser_request_tab', { args: { tabId: 20 } });
  assert.equal(taken.shared, true);
  assert.equal(activate.mock.callCount(), 0);
});

test('an agent takes an open tab at once, with no step for the user', async (t) => {
  const { one, panel, controller, open } = await openTabsFixture(t);
  await one('browser_request_tab');
  const taken = { tabId: 20, title: 'Quarterly\nReport', url: 'https://docs.test/report?key=1#top', shared: true };
  const { sessionKey, ...first } = await one('browser_request_tab', { tabId: 20 });
  assert.deepEqual(first, taken);
  assert.deepEqual(panel().requests, [], 'the earlier request for a tab is settled');
  assert.deepEqual(
    await one('browser_request_tab', { tabId: 20 }),
    { ...taken, sessionKey },
    'asking again changes nothing',
  );
  const [feed] = controller.stateFor(owner, open[1]).agents;
  assert.deepEqual(feed.tabs, [{ tabId: 20, origin: 'https://docs.test' }]);
  assert.deepEqual(feed.steps[1], { key: 'stepUseOpenTab' });
  assert.equal((await one('browser_request_tab', { tabId })).shared, true, 'a tab in the sidebar moves to the agent');
  assert.equal(panel().active.owner, agent);
  open[1].title = undefined;
  assert.equal((await one('browser_request_tab', { tabId: 20 })).title, '');
});

test('an agent takes a tab another agent holds, but not one the person took over', async (t) => {
  const { controller, one, two } = await openTabsFixture(t);
  await one('browser_request_tab', { tabId: 20 });
  assert.equal((await two('browser_request_tab', { tabId: 20 })).shared, true);
  await assert.rejects(one('browser_snapshot', { tabId: 20 }), /not shared with your session/);
  await controller.takeOver(20);
  await assert.rejects(one('browser_request_tab', { tabId: 20 }), {
    message: /^The user took over that tab from .+\. Wait until they click Continue, or choose another tab\.$/,
    failure: { code: 'NO_ACCESS', retryable: false },
  });
});

test('an agent is told why it cannot take a tab', async (t) => {
  const { one, two, browser } = await openTabsFixture(t);
  await assert.rejects(one('browser_snapshot', { tabId: 20 }), {
    message: 'This tab is not shared with your session. Call browser_request_tab with its tabId to use it.',
  });
  await one('browser_request_tab', { tabId: 20 });
  await assert.rejects(one('browser_request_tab', { tabId: 404 }), {
    message: 'That tab is closed. List the open tabs again.',
    failure: { code: 'TAB_CLOSED', retryable: false },
  });
  await assert.rejects(one('browser_request_tab', { tabId: 22 }), /does not show a web page/);
  const { tab } = browser;
  let raced = false;
  browser.tab = async (id) => {
    if (id === 21 && !raced) {
      raced = true;
      await two('browser_request_tab', { tabId: 21 });
    }
    return tab(id);
  };
  await assert.rejects(one('browser_request_tab', { tabId: 21 }), /Another session took the tab/);
  assert.equal((await two('browser_list_tabs')).tabs[0].tabId, 21, 'the first session keeps the tab');
});

test('a tab the browser unloaded is loaded again when an agent takes it', async (t) => {
  const sleeping = { id: 30, title: 'Asleep', url: 'https://sleep.test/', windowId: 1, discarded: true };
  const { one, browser, controller, reloads, timers } = await openTabsFixture(t, [sleeping]);
  browser.reload = async (id) => {
    reloads.push(id);
    controller.tabChanged(id, { status: 'loading' });
    Object.assign(sleeping, { discarded: false, status: 'complete' });
  };
  const taking = one('browser_request_tab', { tabId: 30 });
  await runTimers(timers);
  const taken = await taking;
  assert.equal(taken.shared, true);
  assert.match(taken.pageReloaded, /loaded it again/);
  assert.deepEqual(reloads, [30]);
  assert.equal('pageReloaded' in (await one('browser_request_tab', { tabId: 30 })), false, 'the page is awake now');
  assert.deepEqual(reloads, [30]);
});

test('a cancelled tab request leaves the previous grant and its attachments in place', async (t) => {
  const { browser, controller, panel, call } = await openTabsFixture(t);
  await controller.attachFiles(tabId, origin, [{ name: 'notes.txt', mimeType: 'text/plain', data: 'YQ==' }]);
  const abort = new AbortController();
  const access = browser.hasAccess;
  browser.hasAccess = async (url) => {
    abort.abort(new Error('Tab request cancelled'));
    return access(url);
  };
  await assert.rejects(
    controller.call(agent, 'browser_request_tab', { args: { tabId }, signal: abort.signal }),
    /Tab request cancelled/,
  );
  assert.equal(panel().active.owner, owner);
  const { files } = await call('browser_list_attachments');
  assert.equal(files[0].name, 'notes.txt');
});

test('asking for an already held tab detects a replacement during lookup', async (t) => {
  const { browser, controller, one, share } = await openTabsFixture(t);
  await one('browser_request_tab', { tabId });
  const lookup = browser.tab;
  browser.tab = async (id) => {
    browser.tab = lookup;
    controller.release(tabId);
    await share();
    return lookup(id);
  };
  await assert.rejects(one('browser_request_tab', { tabId }), /The tab was released/);
});
