import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';

const popupTabId = 21;
// The query and fragment stay in receipts, since nothing in them reads as a secret.
const popupUrl = 'https://popup.test/report?private=1#secret';
const popup = { id: popupTabId, url: popupUrl, windowId: 2 };

async function popupFixture(t) {
  const { browser, controller, call, panel, tab, state, timers } = await controllerFixture(t, {});
  const pages = new Map([
    [tabId, tab],
    [popupTabId, popup],
  ]);
  browser.tab = async (id) => {
    if (!pages.has(id)) throw new Error('Tab closed');
    return pages.get(id);
  };
  browser.openTabs = async () => [...pages.values()];
  browser.closeTab = t.mock.fn(async (id) => {
    pages.delete(id);
    controller.tabClosed(id);
  });
  const list = (signal) => call('browser_tab', { action: 'list_popups' }, signal);
  const adopt = (id = popupTabId, signal) => call('browser_tab', { action: 'adopt_popup', popupTabId: id }, signal);
  const report = (openerTabId = tabId, id = popupTabId) => controller.popupOpened({ openerTabId, tabId: id });
  return { browser, controller, pages, call, panel, list, adopt, report, state, timers };
}

test('discover only targets from the shared opener and close only the adopted tab', async (t) => {
  const { browser, pages, call, list, adopt, report } = await popupFixture(t);
  const unrelated = { ...popup, id: popupTabId + 1 };
  pages.set(unrelated.id, unrelated);
  report(unrelated.id, popupTabId);
  report(unrelated.id, unrelated.id);
  assert.deepEqual(await list(), { tabId, popups: [], untrustedPageContent: true });
  await assert.rejects(adopt(unrelated.id), { message: 'This popup was not opened by the shared tab.' });

  report();
  assert.deepEqual((await list()).popups, [
    { tabId: popupTabId, openerTabId: tabId, url: popupUrl, windowId: 2, shared: false },
  ]);
  await assert.rejects(call('browser_tab', { tabId: popupTabId, action: 'close' }), /not shared with your session/);
  const receipt = { tabId: popupTabId, openerTabId: tabId, url: popupUrl, shared: true };
  assert.deepEqual(await adopt(), receipt);
  assert.deepEqual(await adopt(), receipt);
  assert.deepEqual((await list()).popups, [{ ...receipt, windowId: 2 }]);
  assert.deepEqual(await call('browser_tab', { tabId: popupTabId, action: 'close' }), {
    tabId: popupTabId,
    disposed: true,
  });
  assert.deepEqual(
    browser.closeTab.mock.calls.map(({ arguments: args }) => args),
    [[popupTabId]],
  );
  assert.deepEqual([...pages.keys()], [tabId, unrelated.id]);
  assert.deepEqual((await list()).popups, []);
});

test('a popup still blank after a second is shared as its own blank page', async (t) => {
  const { pages, controller, adopt, report, state, timers } = await popupFixture(t);
  pages.set(popupTabId, { ...popup, url: 'about:blank' });
  report();
  const pending = adopt();
  const poll = () => [...timers].find(([timer]) => timer.delay === 125);
  for (let attempt = 0; attempt < 30 && !poll(); attempt++) await setImmediate();
  const [timer, expire] = poll();
  timers.delete(timer);
  state.now += 1_000;
  expire();
  assert.deepEqual(await pending, { tabId: popupTabId, openerTabId: tabId, url: 'about:blank', shared: true });
  controller.release(popupTabId);
});

test('a separate owner keeps the popup and an unreadable target is omitted', async (t) => {
  const { controller, pages, list, adopt, report } = await popupFixture(t);
  report();
  const other = 'other';
  controller.connect(other, 'Other session');
  await controller.share({ owner: other, panel: other, tabId: popupTabId, origin: new URL(popupUrl).origin });
  await assert.rejects(adopt(), /The popup could not be shared/);
  assert.deepEqual((await list()).popups, [
    { tabId: popupTabId, openerTabId: tabId, url: popupUrl, windowId: 2, shared: false },
  ]);
  assert.deepEqual((await controller.call(other, 'browser_list_tabs')).tabs, [
    { tabId: popupTabId, openerTabId: tabId, url: popupUrl },
  ]);
  pages.delete(popupTabId);
  assert.deepEqual((await list()).popups, []);
});

function delayLookup(browser) {
  const lookup = browser.tab;
  const { promise, resolve } = Promise.withResolvers();
  browser.tab = (id) => (id === popupTabId ? promise : lookup(id));
  return () => resolve(popup);
}

test('listing excludes a target closed during lookup and exits on cancellation', async (t) => {
  const { browser, controller, list, report } = await popupFixture(t);
  report();
  const finish = delayLookup(browser);
  const pending = list();
  await setImmediate();
  controller.tabClosed(popupTabId);
  finish();
  assert.deepEqual((await pending).popups, []);

  report();
  const abort = new AbortController();
  const finishSecond = delayLookup(browser);
  const cancelled = list(abort.signal);
  await setImmediate();
  abort.abort(new Error('Cancelled listing'));
  finishSecond();
  await assert.rejects(cancelled, { message: 'Cancelled listing' });
});

test('adoption rechecks both tabs and cancellation before committing ownership', async (t) => {
  for (const ending of ['closed', 'released', 'stopped', 'cancelled']) {
    await t.test(ending, async (t) => {
      const { browser, controller, adopt, report } = await popupFixture(t);
      report();
      const finish = delayLookup(browser);
      const abort = new AbortController();
      const pending = adopt(popupTabId, abort.signal);
      await setImmediate();
      if (ending === 'closed') controller.tabClosed(popupTabId);
      if (ending === 'released') controller.release(tabId);
      if (ending === 'stopped') controller.stop();
      if (ending === 'cancelled') abort.abort(new Error('Cancelled adoption'));
      finish();
      const expected = {
        closed: /The popup could not be shared/,
        released: /The tab was released/,
        stopped: /The tab was released/,
        cancelled: /Cancelled adoption/,
      };
      await assert.rejects(pending, expected[ending]);
      const { tabs } = await controller.call(owner, 'browser_list_tabs');
      assert.ok(!tabs.some(({ tabId }) => tabId === popupTabId));
    });
  }
});

test('transferring the opener discards targets from its previous share', async (t) => {
  const { controller, report } = await popupFixture(t);
  report();
  const other = 'other';
  controller.connect(other, 'Other session');
  await controller.share({ owner: other, panel: other, tabId, origin, transfer: true });
  const { popups } = await controller.call(other, 'browser_tab', { args: { tabId, action: 'list_popups' } });
  assert.deepEqual(popups, []);
});

test('popup replacement updates the opener without adopting the replacement automatically', async (t) => {
  const { controller, pages, list, report } = await popupFixture(t);
  report();
  pages.set(77, { ...popup, id: 77 });
  controller.tabClosed(popupTabId, 77);
  assert.deepEqual((await list()).popups, [
    { tabId: 77, openerTabId: tabId, url: popupUrl, windowId: 2, shared: false },
  ]);
});

test('a replacement inherits an adopted popup share and its children but no document references', async (t) => {
  const { controller, pages, report, adopt, list, call, browser } = await popupFixture(t);
  const observed = [];
  browser.observeNetwork = (id) => {
    observed.push(id);
    return { stop: () => observed.push(-id) };
  };
  report();
  await adopt();
  browser.frames = async () => [{ frameId: 0, documentId: 'root', documentLifecycle: 'active', url: popup.url }];
  await call('browser_snapshot', { tabId: popupTabId });
  assert.ok(controller.sidebarCheckpoint(owner).grants.find((grant) => grant.tabId === popupTabId).refs.length);
  report(popupTabId, 31);
  pages.set(31, { ...popup, id: 31 });
  const replacement = 77;
  pages.set(replacement, { ...popup, id: replacement });
  controller.tabClosed(popupTabId, replacement);
  assert.deepEqual(controller.sidebarCheckpoint(owner).grants.find((grant) => grant.tabId === replacement).refs, []);
  assert.deepEqual(observed, [popupTabId, -popupTabId, replacement]);
  assert.deepEqual((await list()).popups, [
    { tabId: replacement, openerTabId: tabId, url: popupUrl, windowId: 2, shared: true },
  ]);
  assert.equal((await call('browser_tab', { tabId: replacement, action: 'list_popups' })).popups[0].tabId, 31);
  await assert.rejects(call('browser_list_attachments', { tabId: popupTabId }), /not shared/);
  assert.equal((await adopt(replacement)).shared, true);
  browser.hasAccess = async () => false;
  await assert.rejects(call('browser_list_attachments', { tabId: replacement }), /access was revoked/);
});

test('replacement preserves a manual handoff and never overwrites an existing owner', async (t) => {
  const { controller, pages, report, adopt, panel } = await popupFixture(t);
  report();
  await adopt();
  await controller.takeOver(popupTabId);
  pages.set(77, { ...popup, id: 77 });
  controller.tabClosed(popupTabId, 77);
  const [card] = panel().handoffs;
  assert.equal(card.tabId, 77);
  await controller.resumeHandoff(card.id, 77);
  controller.connect('other', 'Other');
  await controller.share({ owner: 'other', panel: 'other', tabId: popupTabId, origin: new URL(popupUrl).origin });
  controller.tabClosed(77, popupTabId);
  assert.equal(controller.stateFor('other', popup).active.owner, 'other');
});

async function agentPopupFixture(t) {
  const fixture = await popupFixture(t);
  const { controller } = fixture;
  const agent = 'agent:popup';
  controller.connect(agent, 'Opener agent');
  await controller.share({ owner: agent, panel: agent, tabId, origin, transfer: true });
  const call = (name, args, signal) => controller.call(agent, name, { args, signal });
  return { ...fixture, agent, call };
}

test('the opener agent can use its pending popup immediately across windows', async (t) => {
  const { browser, call, controller, report } = await agentPopupFixture(t);
  const finish = delayLookup(browser);
  report();
  report();
  const args = { tabId: popupTabId };
  const cancelled = new AbortController();
  const stopped = call('browser_list_attachments', args, cancelled.signal);
  const tools = [
    call('browser_list_attachments', args),
    call('browser_tab', { tabId, action: 'adopt_popup', popupTabId }),
  ];
  cancelled.abort(new Error('Cancelled while the popup opened'));
  await assert.rejects(stopped, /Cancelled while the popup opened/);
  finish();
  const [attachments, adopted] = await Promise.all(tools);
  assert.deepEqual(attachments, { files: [] });
  assert.deepEqual(adopted, { ...args, openerTabId: tabId, url: popupUrl, shared: true });
  const { tabs } = await call('browser_list_tabs', { all: true });
  assert.equal(tabs.find((entry) => entry.tabId === popupTabId).openerTabId, tabId);
  controller.connect('agent:peer', 'Peer agent');
  await assert.rejects(controller.call('agent:peer', 'browser_list_attachments', { args }), /not shared/);
});

test('a popup that already has an owner or loses its opener stays with its current owner', async (t) => {
  const { browser, call, controller, report, pages } = await agentPopupFixture(t);
  const held = { ...popup, id: 22, openerTabId: tabId };
  pages.set(held.id, held);
  await controller.share({ owner, panel: owner, tabId: held.id, origin: new URL(held.url).origin });
  report(tabId, held.id);
  assert.equal(controller.stateFor(owner, held).active.owner, owner);
  assert.deepEqual((await controller.call(owner, 'browser_list_tabs')).tabs, [
    { tabId: held.id, url: held.url, openerTabId: tabId },
  ]);

  const finish = delayLookup(browser);
  report();
  const pending = call('browser_list_attachments', { tabId: popupTabId });
  controller.release(tabId);
  finish();
  await assert.rejects(pending, /not shared/);
});
