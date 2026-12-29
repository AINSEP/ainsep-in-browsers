import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, owner, ref, tabId } from './fixture.mjs';

const site = 'https://news.test';
const unsharedObservation =
  'The browser opened the tab but could not share it. Share the tab directly if access is still needed.';

// Agent-opened tabs get IDs well above the fixture's shared tab.
function openedTabs(browser) {
  const pages = new Map();
  const opened = [];
  const grouped = [];
  const read = browser.tab;
  browser.openBackgroundTab = async (url) => {
    const id = 100 + opened.length;
    opened.push(url);
    pages.set(id, { id, url, status: 'loading', windowId: 1 });
    return { id };
  };
  browser.tab = async (id) => {
    const page = pages.get(id);
    if (!page) return read(id);
    if (page.lookup) return page.lookup(page);
    return page;
  };
  browser.groupTab = async (tab, groupOwner) => {
    grouped.push([tab.id, groupOwner]);
    return true;
  };
  return { pages, opened, grouped };
}

function open(controller, { url = site + '/start', as = owner, signal } = {}) {
  return controller.call(as, 'browser_open', { args: { url }, signal });
}

// The fixture parks timers. Run the next load poll once it is scheduled, after any page change.
async function nextPoll(timers, beforePoll = () => {}) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const entry = [...timers].find(([timer]) => timer.delay === 125);
    if (entry) {
      timers.delete(entry[0]);
      beforePoll();
      entry[1]();
      return;
    }
    await setImmediate();
  }
  assert.fail('The tab was not polled again.');
}

test('browser_open shares new sites at once and preserves pending manual share requests', async (t) => {
  const { controller, browser, panel } = await controllerFixture(t);
  const { opened, grouped, pages } = openedTabs(browser);
  controller.connect('agent:fixture', 'Agent');
  await controller.call('agent:fixture', 'browser_request_tab');
  const { sessionKey, ...receipt } = await open(controller, { as: 'agent:fixture' });
  assert.ok(sessionKey);
  assert.deepEqual(
    receipt,
    { tabId: 100, url: site + '/start', opened: true, shared: true, grouped: true },
    'share the committed tab without waiting for it to finish loading',
  );
  assert.deepEqual(grouped, [[100, 'agent:fixture']], 'group the tab under its session');
  assert.deepEqual(
    panel().requests,
    [{ id: 'agent:fixture', label: 'Agent' }],
    'preserve the request for a user-selected tab',
  );

  const other = await open(controller, { as: 'agent:fixture', url: 'https://other.test/report?private=1' });
  assert.equal(other.shared, true);
  assert.equal(other.url, 'https://other.test/report?private=1', 'show the whole address in the receipt');
  assert.deepEqual(opened, [site + '/start', 'https://other.test/report?private=1']);
  assert.deepEqual(
    (await controller.call('agent:fixture', 'browser_list_tabs')).tabs.map(({ tabId: id }) => id),
    [...pages.keys()],
    'give the agent only its own tabs',
  );
  await assert.rejects(open(controller, { url: 'chrome://settings' }), {
    message: 'Open a page the browser allows.',
  });
  await assert.rejects(open(controller, { signal: AbortSignal.abort() }), {
    name: 'AbortError',
    message: 'This operation was aborted',
  });
});

test('browser_open uses the window of the latest tab the session still has', async (t) => {
  const { controller, browser } = await controllerFixture(t);
  const { pages } = openedTabs(browser);
  const as = 'agent:fixture';
  controller.connect(as, 'Agent');
  const openTab = browser.openBackgroundTab;
  const windows = [];
  browser.openBackgroundTab = async (url, windowId) => {
    windows.push(windowId);
    const opened = await openTab(url);
    pages.get(opened.id).windowId = 10 + windows.length;
    return opened;
  };
  for (let count = 0; count < 3; count++) await open(controller, { as });
  pages.get(102).lookup = () => {
    throw new Error('The tab closed.');
  };
  await open(controller, { as });
  assert.deepEqual(windows, [undefined, 11, 12, 12], 'ignore the tab another session shares and one that closed');
});

test('browser_open waits for a web URL and shares a committed redirect destination', async (t) => {
  const { controller, browser, timers } = await controllerFixture(t);
  const { pages } = openedTabs(browser);
  const target = 'https://redirect.test/landing';
  browser.openBackgroundTab = async () => {
    pages.set(100, { id: 100, url: 'about:blank', status: 'loading', windowId: 1 });
    return { id: 100 };
  };
  const pending = open(controller);
  await nextPoll(timers, () => {
    pages.get(100).url = target;
  });
  assert.deepEqual(await pending, { tabId: 100, url: target, opened: true, shared: true, grouped: false });
  const listed = await controller.call(owner, 'browser_list_tabs');
  assert.deepEqual(listed.tabs.at(-1), { tabId: 100, url: target });
});

test('browser_open shares a blank page at once when that is the page asked for', async (t) => {
  const { controller, browser } = await controllerFixture(t);
  openedTabs(browser);
  const receipt = await open(controller, { url: 'about:blank' });
  assert.equal(receipt.shared, true);
  assert.equal(receipt.url, 'about:blank');
});

test('browser_open reports the opened tab when lookup, access, or the load window fails', async (t) => {
  const { controller, browser, timers, state } = await controllerFixture(t);
  const { pages, grouped } = openedTabs(browser);
  const cases = [
    [
      'closed tab',
      () => {
        throw new Error('No tab');
      },
    ],
    [
      'expired load window',
      (page) => {
        state.now += 30_000;
        return { ...page, url: 'about:blank' };
      },
    ],
    [
      'denied host access',
      (page) => {
        browser.hasAccess = async (url) => url.origin !== site;
        return page;
      },
    ],
  ];
  for (const [name, lookup] of cases) {
    const id = 100 + pages.size;
    browser.openBackgroundTab = async (url) => {
      pages.set(id, { id, url, status: 'loading', windowId: 1, lookup });
      return { id };
    };
    const result = open(controller);
    if (name === 'expired load window') await nextPoll(timers);
    assert.deepEqual(await result, { tabId: id, opened: true, shared: false, observed: unsharedObservation }, name);
  }
  assert.deepEqual(grouped, [], 'group only shared tabs');
});

test('browser_open does not commit after Stop, disconnect, or cancellation', async (t) => {
  const { controller, browser } = await controllerFixture(t);
  const { pages } = openedTabs(browser);
  const access = browser.hasAccess;
  for (const interrupt of ['stop', 'disconnect', 'abort']) {
    const abort = new AbortController();
    const agent = 'agent:fixture';
    const id = 100 + pages.size;
    controller.connect(agent, 'Agent');
    browser.openBackgroundTab = async (url) => {
      pages.set(id, {
        id,
        url,
        lookup: (page) => {
          if (interrupt === 'abort') abort.abort();
          return page;
        },
      });
      if (interrupt === 'stop') controller.stop();
      return { id };
    };
    browser.hasAccess = async (url) => {
      if (interrupt === 'disconnect') controller.disconnect(agent);
      return access(url);
    };
    assert.deepEqual(
      await open(controller, { as: agent, signal: abort.signal }),
      { tabId: id, opened: true, shared: false, observed: unsharedObservation },
      interrupt,
    );
  }
});

test('navigation keeps the tab shared across origins, clears refs, and skips cross-origin recording', async (t) => {
  const entries = [];
  const { controller, browser, tab, root, call } = await controllerFixture(
    t,
    {},
    { onOperation: (entry) => entries.push(entry) },
  );
  const destination = site + '/landing';
  browser.navigate = async (id, url) => {
    assert.equal(id, tabId);
    assert.equal(url, 'https://redirect.test/start');
    tab.url = destination;
    root.url = destination;
  };
  await call('browser_snapshot');
  assert.equal((await call('browser_navigate', { url: 'https://redirect.test/start' })).dispatched, true);
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [{ tabId, url: destination }]);
  await assert.rejects(call('browser_element', { ref }), /Stale/);
  assert.equal((await call('browser_snapshot')).frames[0].title, 'root');
  assert.deepEqual(entries, []);
});

test('browser_tab open shares a child at its committed origin, then focuses and closes it directly', async (t) => {
  const { controller, browser, call } = await controllerFixture(t, {});
  const child = { id: tabId + 1, url: site + '/child', status: 'loading', windowId: 1 };
  const read = browser.tab;
  browser.tab = async (id) => (id === child.id ? child : read(id));
  browser.openTab = async (url) => {
    assert.equal(url, 'https://redirect.test/child');
    return { id: child.id };
  };
  browser.focusTab = t.mock.fn();
  browser.closeTab = t.mock.fn();
  assert.deepEqual(await call('browser_tab', { action: 'open', url: 'https://redirect.test/child' }), {
    tabId: child.id,
    openerTabId: tabId,
    opened: true,
    shared: true,
    grouped: false,
  });
  const listed = await controller.call(owner, 'browser_list_tabs');
  assert.deepEqual(listed.tabs.at(-1), { tabId: child.id, url: child.url, openerTabId: tabId });
  assert.equal((await call('browser_tab', { tabId: child.id, action: 'focus' })).focused, true);
  assert.equal((await call('browser_tab', { tabId: child.id, action: 'close' })).disposed, true);
  assert.deepEqual(browser.focusTab.mock.calls[0].arguments, [child.id]);
  assert.deepEqual(browser.closeTab.mock.calls[0].arguments, [child.id]);
  assert.equal((await controller.call(owner, 'browser_list_tabs')).tabs.length, 1);
});

test('a redirect between the two share lookups retries with the new origin', async (t) => {
  const { controller, browser, timers } = await controllerFixture(t);
  openedTabs(browser);
  const lookup = browser.tab;
  let reads = 0;
  const target = 'https://redirect.test/done';
  browser.tab = async (id) => {
    const tab = await lookup(id);
    return id === 100 && reads++ > 0 ? { ...tab, url: target } : tab;
  };
  const pending = open(controller);
  await nextPoll(timers);
  assert.equal((await pending).url, target);
});

test('a redirect during the permission check retries sharing the committed destination', async (t) => {
  const { controller, browser, timers } = await controllerFixture(t);
  const { pages } = openedTabs(browser);
  const lookup = browser.tab;
  browser.tab = async (id) => ({ ...(await lookup(id)) });
  const target = 'https://redirect.test/done';
  const checked = [];
  browser.hasAccess = async (url) => {
    checked.push(url.origin);
    pages.get(100).url = target;
    return url.origin !== site;
  };
  const pending = open(controller);
  await nextPoll(timers);
  assert.equal((await pending).url, target);
  assert.deepEqual(checked, [site, new URL(target).origin]);
});

test('an abort during agent grouping rolls back only the new grant', async (t) => {
  const { controller, browser } = await controllerFixture(t);
  openedTabs(browser);
  const as = 'agent:abort';
  controller.connect(as, 'Agent');
  const abort = new AbortController();
  browser.groupTab = async () => {
    abort.abort();
    return true;
  };
  assert.deepEqual(await open(controller, { as, signal: abort.signal }), {
    tabId: 100,
    opened: true,
    shared: false,
    observed: unsharedObservation,
  });
  assert.deepEqual((await controller.call(as, 'browser_list_tabs')).tabs, [], 'roll back the new grant');
});

test('a replacement cannot inherit a still unconfirmed share during grouping', async (t) => {
  const { controller, browser } = await controllerFixture(t);
  const { pages } = openedTabs(browser);
  const as = 'agent:opening';
  controller.connect(as, 'Opening agent');
  browser.groupTab = async (tab) => {
    pages.set(101, { ...tab, id: 101 });
    controller.tabClosed(tab.id, 101);
    return true;
  };
  assert.equal((await open(controller, { as })).shared, false);
  assert.deepEqual((await controller.call(as, 'browser_list_tabs')).tabs, []);
});
