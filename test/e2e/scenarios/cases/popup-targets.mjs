import assert from 'node:assert/strict';
import { assertOutcome, assertToolError, buttonRef, fixtureRef, waitForPage } from './helpers.mjs';

async function discover({ mcp, fixture, waitFor }, { tabId, page }) {
  const list = { tabId, action: 'list_popups' };
  assert.deepEqual(await mcp.call('browser_tab', list), { tabId, popups: [], untrustedPageContent: true });
  const linkRef = await fixtureRef(mcp, tabId, 'Open fixture in a new tab');
  const linkReceipt = await mcp.call('browser_click', { tabId, ref: linkRef });
  await page.click('#open-popup');
  const popupUrl = fixture.otherUrl('/popup-target');
  const tabUrl = fixture.url('/next');
  const { popups } = await waitFor(async () => {
    const result = await mcp.call('browser_tab', list);
    return [popupUrl, tabUrl].every((url) => result.popups.some((target) => target.url === url)) && result;
  }, 'the popup window and new tab from the fixture opener');
  assert.deepEqual(popups.map(({ url }) => url).sort(), [popupUrl, tabUrl].sort());
  const popup = popups.find(({ url }) => url === popupUrl);
  const child = popups.find(({ url }) => url === tabUrl);
  assert.notEqual(popup.windowId, child.windowId, 'The popup opened in a separate window.');
  assert.equal(popup.shared, false);
  assert.equal(child.shared, false);
  assert.equal(linkReceipt.dispatched, true);
  assert.equal(linkReceipt.childTabId, child.tabId, 'The click receipt returned the page-opened tab ID.');
  return { popup, child };
}

async function usePopup({ mcp, findPage, waitFor }, openerId, popup) {
  const { tabId, url } = popup;
  assertToolError(await mcp.callRaw('browser_snapshot', { tabId }), 'This tab is not shared with your session.');
  const adopt = { tabId: openerId, action: 'adopt_popup', popupTabId: tabId };
  await assertOutcome(mcp, { name: 'browser_tab', args: adopt }, (receipt) => {
    assert.deepEqual(receipt, { tabId, url, shared: true });
  });
  const page = await findPage(url);
  await waitForPage({ page, waitFor }, url);
  const ref = await buttonRef(mcp, tabId);
  await mcp.call('browser_click', { tabId, ref });
  assert.equal(await page.evaluate("document.querySelector('#result').textContent"), 'false');
  const args = { tabId, action: 'close' };
  await assertOutcome(mcp, { name: 'browser_tab', args }, (receipt) => {
    assert.deepEqual(receipt, { tabId, disposed: true });
  });
}

async function run(session) {
  const { mcp, fixture, findPage, waitFor, openFixture } = session;
  const unrelated = await openFixture('/form');
  const opener = await openFixture('/popup-opener');
  await mcp.call('browser_tab', { tabId: opener.tabId, action: 'focus' });
  const { popup, child } = await discover(session, opener);
  const adopt = { tabId: opener.tabId, action: 'adopt_popup', popupTabId: unrelated.tabId };
  assertToolError(await mcp.callRaw('browser_tab', adopt), 'This popup was not opened by the shared tab.');
  await usePopup(session, opener.tabId, popup);
  const { popups } = await mcp.call('browser_tab', { tabId: opener.tabId, action: 'list_popups' });
  assert.deepEqual(popups, [child]);
  assert.equal(await opener.page.evaluate('location.href'), fixture.url('/popup-opener'));
  assert.equal(await unrelated.page.evaluate('location.href'), fixture.url('/form'));
  const adoptSibling = { ...adopt, popupTabId: child.tabId };
  const shared = { tabId: child.tabId, url: child.url, shared: true };
  assert.deepEqual(await mcp.call('browser_tab', adoptSibling), shared);
  assert.deepEqual(await mcp.call('browser_tab', adoptSibling), shared);
  const listing = await mcp.call('browser_tab', { tabId: opener.tabId, action: 'list_popups' });
  assert.deepEqual(listing.popups, [{ ...child, shared: true }]);
  const sibling = await findPage(child.url);
  await waitForPage({ page: sibling, waitFor }, child.url);
}

export const popupTargets = {
  id: 'popup-targets',
  title: 'Discover and adopt page-opened targets, then close only the selected popup',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
