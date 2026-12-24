import assert from 'node:assert/strict';
import { fixtureTitle } from '../fixtures.mjs';
import { assertOutcome, buttonRef, assertToolError, waitForPage, notSharedMessage } from './helpers.mjs';

async function openAndList({ mcp, fixture, findPage, waitFor }) {
  const url = fixture.url('/');
  const { tabId } = await assertOutcome(mcp, { name: 'browser_open', args: { url } }, async (receipt) => {
    assert.equal(receipt.opened, true);
    assert.equal(receipt.shared, true);
    assert.equal(receipt.url, url);
    const page = await findPage(url);
    await waitForPage({ page, waitFor }, url);
    assert.equal(await page.evaluate('document.title'), fixtureTitle);
  });
  await assertOutcome(mcp, { name: 'browser_list_tabs' }, ({ tabs }) => assert.deepEqual(tabs, [{ tabId, url }]));
  return { tabId, page: await findPage(url) };
}

async function requestAndRelease({ mcp, panel, waitFor, fixture }, tabId) {
  await assertOutcome(mcp, { name: 'browser_tab', args: { tabId, action: 'focus' } }, async (receipt) => {
    assert.deepEqual(receipt, { tabId, focused: true });
    const active = await panel.evaluate(
      '(globalThis.browser ?? globalThis.chrome).tabs.query({ active: true, lastFocusedWindow: true }).then(tabs => tabs[0]?.id)',
    );
    assert.equal(active, tabId);
  });
  const ref = await buttonRef(mcp, tabId);
  await assertOutcome(mcp, { name: 'browser_release_tab', args: { tabId } }, async (receipt) => {
    assert.deepEqual(receipt, { released: true });
    assert.deepEqual((await mcp.call('browser_list_tabs')).tabs, []);
    assertToolError(await mcp.callRaw('browser_element', { tabId, ref }), notSharedMessage);
  });
  await assertOutcome(mcp, { name: 'browser_request_tab' }, async ({ status }) => {
    assert.equal(status, 'waiting_for_user');
    await waitFor(
      () =>
        panel.evaluate(`(() => {
      const button = document.querySelector('#requests button');
      return button && !button.disabled && button.getClientRects().length > 0;
    })()`),
      'the pending share request in the sidebar',
    );
    await panel.click('#requests button');
    await waitFor(
      async () => (await mcp.call('browser_list_tabs')).tabs.some((tab) => tab.tabId === tabId),
      'the existing fixture tab to be shared again',
    );
    assert.deepEqual((await mcp.call('browser_list_tabs')).tabs, [{ tabId, url: fixture.url('/') }]);
  });
}

async function useOpenTab({ mcp, panel, fixture, waitFor }) {
  const url = fixture.url('/next#already-open');
  const opened = await panel.evaluate(
    `(globalThis.browser ?? globalThis.chrome).tabs.create({ url: ${JSON.stringify(url)}, active: false }).then(tab => tab.id)`,
  );
  const find = async () => (await mcp.call('browser_list_tabs', { query: 'fixture next#ALREADY-open' })).tabs;
  await waitFor(async () => (await find()).length === 1, 'the open tab to be listed by its address');
  const [found] = await find();
  assert.equal(found.tabId, opened);
  assert.equal(found.shared, undefined);
  assert.equal(found.url, fixture.url('/next'), 'the listed address leaves out the fragment');
  const all = (await mcp.call('browser_list_tabs', { all: true })).tabs;
  assert.ok(all.some(({ tabId }) => tabId === opened));
  assertToolError(await mcp.callRaw('browser_snapshot', { tabId: opened }), notSharedMessage);
  await assertOutcome(mcp, { name: 'browser_request_tab', args: { tabId: opened } }, async (receipt) => {
    assert.equal(receipt.shared, true, 'no sidebar step is needed');
    const { frames } = await mcp.call('browser_snapshot', { tabId: opened });
    assert.equal(frames[0].url, fixture.url('/next'));
    // The sidebar redraws on a timer, which a background tab runs at most once a second.
    await waitFor(
      async () => (await panel.evaluate("document.querySelectorAll('#requests button').length")) === 0,
      'the sidebar to show no pending share request',
    );
  });
  await mcp.call('browser_tab', { tabId: opened, action: 'close' });
}

async function observePage({ mcp, waitFor }, { tabId, page }) {
  const viewport = () =>
    page.evaluate('({ width: Math.round(visualViewport.width), height: Math.round(visualViewport.height) })');
  const outer = () => page.evaluate('({ width: outerWidth, height: outerHeight })');
  const initial = await outer();
  const args = { tabId, width: initial.width - 160, height: initial.height - 120 };
  await assertOutcome(mcp, { name: 'browser_resize', args }, async ({ window }) => {
    await waitFor(async () => (await outer()).width === window.width, 'the resized fixture viewport');
    assert.deepEqual(window, await outer());
    assert.ok(window.width < initial.width && window.height < initial.height);
  });
  await page.evaluate("fetch('/next').then(response => response.text())");
  await assertOutcome(mcp, { name: 'browser_page_metrics', args: { tabId } }, async (result) => {
    assert.deepEqual(result.viewport, await viewport());
    assert.equal(result.readyState, 'complete');
    assert.ok(result.resourceTypes.request > 0);
  });
}

async function readScriptValues({ mcp, waitFor }, { tabId, page }) {
  const pattern = 'Fixture console marker';
  await mcp.call('browser_console', { tabId, pattern });
  await page.evaluate(`void console.warn(${JSON.stringify(pattern)}, { user: { ids: [4] } }, new Map([['a', 1]]))`);
  await waitFor(
    async () => (await mcp.call('browser_console', { tabId, pattern })).entries.length,
    'the fixture console message',
  );
  await assertOutcome(mcp, { name: 'browser_console', args: { tabId, pattern } }, ({ entries }) => {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].text, `${pattern} {"user":{"ids":[4]}} Map(1)`);
  });
  const expression = "new Map([['a', { b: 1 }]])";
  await assertOutcome(mcp, { name: 'browser_evaluate', args: { tabId, expression } }, (result) => {
    const { type, subtype, description, value } = result;
    assert.deepEqual(
      { type, subtype, description, value },
      { type: 'object', subtype: 'map', description: 'Map(1)', value: '[["a",{"b":1}]]' },
    );
  });
}

export const coverageTabs = {
  id: 'coverage-tabs',
  title: 'Exercise sharing, release, open tabs, resize, page metrics, console reads and script values',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const tab = await openAndList(session);
    await requestAndRelease(session, tab.tabId);
    await useOpenTab(session);
    await observePage(session, tab);
    await readScriptValues(session, tab);
  },
};
