import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';

const site = 'https://news.test';
const declined = { message: 'Site approval declined, cancelled, or timed out.' };
const ended = { message: 'The session ended or stopped during site approval.' };
const unsharedObservation =
  'The tab did not reach the approved site in time, so it is not shared. Ask the user to share it if access is still needed.';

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
  browser.groupTab = async (tab, groupOwner, label) => {
    grouped.push([tab.id, groupOwner, label]);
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

async function pendingApproval(panel) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const [review] = panel().approvals;
    if (review) return review;
    await setImmediate();
  }
  assert.fail('No approval was requested.');
}

test('browser_open asks once per site and session, then opens and shares the tab', async (t) => {
  const { controller, browser, panel, approve } = await controllerFixture(t);
  const { opened, grouped } = openedTabs(browser);
  const first = open(controller);
  const review = await approve();
  assert.deepEqual(
    { site: review.site, origin: review.origin, label: review.label },
    { site: true, origin: site, label: 'Fixture sidebar' },
    'show one site approval for the session',
  );
  assert.equal(review.description, `Open ${site}/start and let this session open other pages on ${site}`);
  assert.deepEqual(
    await first,
    { tabId: 100, url: site + '/start', opened: true, shared: true, grouped: true },
    'share the committed tab without waiting for the page to finish loading',
  );
  assert.deepEqual(grouped, [[100, owner, 'Fixture sidebar']], 'group the tab under the session');

  const second = await open(controller, { url: site + '/next?private=1' });
  assert.equal(second.tabId, 101, 'open the approved site again without asking');
  assert.equal(second.url, site + '/next', 'omit private URL parts from the receipt');
  assert.equal(panel().approvals.length, 0, 'leave no review behind');
  assert.deepEqual(opened, [site + '/start', site + '/next?private=1'], 'open each requested URL');
  assert.deepEqual(
    (await controller.call(owner, 'browser_list_tabs')).tabs.map(({ tabId: id }) => id),
    [tabId, 100, 101],
    'list the opened tabs with the original share',
  );

  const other = open(controller, { url: 'https://other.test/' });
  assert.equal((await approve()).origin, 'https://other.test', 'ask again for a different site');
  assert.equal((await other).shared, true, 'add a second site to the same session');
  await assert.rejects(open(controller, { url: 'file:///fixture' }), { message: 'Open an HTTP(S) web page.' });
});

test('a declined, revoked or unanswered site approval opens nothing', async (t) => {
  const { controller, browser, approve, timers } = await controllerFixture(t);
  const { opened } = openedTabs(browser);
  const refused = assert.rejects(open(controller), declined, 'reject a declined site');
  assert.equal((await approve(false)).site, true);
  await refused;

  const expiring = assert.rejects(open(controller), declined, 'reject an expired site approval');
  await setImmediate();
  const [expiry] = [...timers].find(([timer]) => timer.delay === 100_000);
  timers.get(expiry)();
  await expiring;

  let access = false;
  browser.hasAccess = async (url) => url.origin !== site || access;
  const blocked = assert.rejects(
    open(controller),
    { message: 'The browser did not grant access to this site.' },
    'require host access after approval',
  );
  await approve();
  await blocked;
  access = true;
  const granted = open(controller);
  await approve();
  assert.equal((await granted).shared, true, 'approve once host access exists');
  access = false;
  const revoked = assert.rejects(open(controller), { message: 'The browser did not grant access to this site.' });
  assert.equal((await approve()).site, true, 'ask again after the browser revokes access');
  await revoked;
  assert.deepEqual(opened, [site + '/start'], 'open only the fully approved request');
});

test('Stop and disconnect end site approvals and forget approved sites', async (t) => {
  const { controller, browser, panel, approve } = await controllerFixture(t);
  openedTabs(browser);
  const stopped = assert.rejects(open(controller), declined, 'Stop cancels a pending site approval');
  await pendingApproval(panel);
  controller.stop();
  await stopped;
  assert.equal(panel().approvals.length, 0, 'clear the approval card');

  const late = assert.rejects(open(controller), ended, 'Stop after Allow keeps the site unapproved');
  const review = await pendingApproval(panel);
  assert.equal(review.site, true, 'site approvals still appear after Stop');
  controller.finishApproval(review.id, true);
  controller.stop();
  await late;

  const resumed = open(controller);
  await approve();
  assert.equal((await resumed).shared, true, 'an approved site resumes after Stop');
  controller.stop();
  const again = open(controller);
  await approve();
  assert.equal((await again).shared, true, 'Stop forgets the approved site');

  controller.connect('agent', 'Agent');
  const leaving = assert.rejects(open(controller, { as: 'agent' }), declined, 'disconnect cancels its approval');
  assert.equal((await pendingApproval(panel)).label, 'Agent', 'approvals are per session');
  const access = browser.hasAccess;
  const checking = Promise.withResolvers();
  controller.disconnect('agent');
  await leaving;

  controller.connect('agent', 'Agent');
  browser.hasAccess = async (url) => {
    if (url.origin === site) {
      controller.disconnect('agent');
      checking.resolve();
    }
    return access(url);
  };
  const dropped = assert.rejects(open(controller, { as: 'agent' }), ended, 'reject a disconnect during access checks');
  await approve();
  await checking.promise;
  await dropped;
});

test('agent-opened tabs wait for the approved site and stay unshared when they leave it', async (t) => {
  const { controller, browser, timers, state, approve } = await controllerFixture(t);
  const { pages, grouped } = openedTabs(browser);
  const blank = (page) => {
    page.lookup = undefined;
    return { ...page, url: 'about:blank' };
  };
  browser.openBackgroundTab = async (url) => {
    pages.set(100, { id: 100, url, status: 'loading', windowId: 1, lookup: blank });
    return { id: 100 };
  };
  const first = open(controller);
  await approve();
  await nextPoll(timers);
  assert.equal((await first).shared, true, 'wait until the new tab commits the approved site');

  const cases = [
    ['a redirect to another site', (page) => ({ ...page, url: 'https://other.test/' })],
    [
      'a closed tab',
      () => {
        throw new Error('No tab');
      },
    ],
    [
      'an expired load window',
      (page) => {
        state.now += 4500;
        return { ...page, url: 'about:blank' };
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
    if (name === 'an expired load window') await nextPoll(timers);
    assert.deepEqual(
      await result,
      { tabId: id, opened: true, shared: false, observed: unsharedObservation },
      `leave the tab unshared after ${name}`,
    );
  }
  assert.deepEqual(grouped, [[100, owner, 'Fixture sidebar']], 'group only shared tabs');
});

test('agent-opened tabs stay unshared when the caller or Stop interrupts the share', async (t) => {
  const { controller, browser, approve } = await controllerFixture(t);
  const { pages } = openedTabs(browser);
  const opening = open(controller);
  await approve();
  await opening;

  const abort = new AbortController();
  pages.clear();
  browser.openBackgroundTab = async (url) => {
    pages.set(100, {
      id: 100,
      url,
      lookup: (page) => {
        abort.abort();
        return { ...page, lookup: undefined };
      },
    });
    return { id: 100 };
  };
  const aborted = await open(controller, { signal: abort.signal });
  assert.equal(aborted.shared, false, 'cancellation during lookup leaves the tab unshared');

  const access = browser.hasAccess;
  let checks = 0;
  browser.hasAccess = async (url) => {
    if (url.origin === site && ++checks === 2) controller.stop();
    return access(url);
  };
  pages.clear();
  browser.openBackgroundTab = async (url) => {
    pages.set(100, { id: 100, url });
    return { id: 100 };
  };
  const result = open(controller);
  assert.equal((await result).shared, false, 'Stop during the share check commits no grant');

  browser.hasAccess = access;
  browser.openBackgroundTab = async () => {
    controller.stop();
    return { id: 100 };
  };
  const stopped = open(controller);
  await approve();
  assert.equal((await stopped).shared, false, 'Stop before polling commits no grant');
  await assert.rejects(open(controller, { signal: AbortSignal.abort() }), { message: 'The session is disconnected.' });
});

test('navigation to another site moves the share after one site approval', async (t) => {
  const { controller, browser, tab, timers, call, approve, panel } = await controllerFixture(t);
  const navigations = [];
  let landing;
  browser.navigate = async (id, url) => {
    navigations.push([id, url]);
    if (landing) tab.url = landing;
  };
  const refused = assert.rejects(call('browser_navigate', { url: site + '/a' }), declined);
  await approve(false);
  await refused;
  assert.deepEqual(navigations, [], 'a declined site never navigates');

  const moving = call('browser_navigate', { url: site + '/a' });
  const review = await approve();
  assert.deepEqual([review.site, review.origin], [true, site], 'ask for the destination site');
  await nextPoll(timers);
  await nextPoll(timers, () => {
    tab.url = site + '/a';
  });
  assert.deepEqual(
    await moving,
    { tabId, url: site + '/a', dispatched: true, shared: true },
    'keep the tab shared on the approved site',
  );
  assert.deepEqual(navigations, [[tabId, site + '/a']], 'navigate the shared tab');

  const sameSite = await call('browser_navigate', { url: site + '/b' });
  assert.equal(sameSite.dispatched, true, 'navigate within an approved site without asking');
  assert.equal(panel().approvals.length, 0, 'show no review for an approved site');
  const focusing = call('browser_tab', { action: 'focus' });
  browser.focusTab = async () => {};
  assert.equal((await approve()).site, undefined, 'other tab actions keep their review');
  assert.equal((await focusing).focused, true);

  landing = 'https://elsewhere.test/';
  const lost = call('browser_navigate', { url: origin + '/back' });
  await approve();
  assert.deepEqual(
    await lost,
    { tabId, dispatched: true, shared: false, observed: unsharedObservation },
    'release the tab when it does not reach the approved site',
  );
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [], 'leave no grant behind');
});

test('a new tab on another site needs its site approval and shares under that site', async (t) => {
  const { controller, browser, call, approve, panel } = await controllerFixture(t);
  const child = { id: tabId + 1, url: site + '/child', status: 'complete', windowId: 1 };
  const read = browser.tab;
  browser.tab = async (id) => (id === child.id ? child : read(id));
  browser.openTab = async () => ({ id: child.id });
  browser.groupTab = async () => true;
  const opening = call('browser_tab', { action: 'open', url: child.url });
  const review = await approve();
  assert.deepEqual([review.site, review.origin], [true, site], 'ask for the child site');
  assert.deepEqual(await opening, { tabId: child.id, opened: true, shared: true, grouped: true });
  const listed = await controller.call(owner, 'browser_list_tabs');
  assert.deepEqual(listed.tabs.at(-1), { tabId: child.id, url: child.url }, 'share the child on its own site');

  const again = await call('browser_tab', { action: 'open', url: child.url });
  assert.equal(again.shared, true, 'open the approved site again without asking');
  assert.equal(panel().approvals.length, 0);
});
