import assert from 'node:assert/strict';
import { assertOutcome, waitForPage } from './helpers.mjs';

async function verifyFetchEndsOnNavigation({ fixture, mcp, waitFor }, { tabId, page }) {
  await page.evaluate(`(() => {
    const original = fetch;
    globalThis.fetch = async (...args) => {
      const response = await original(...args);
      if (response.url.endsWith('/events')) globalThis.fixtureFetchStarted = true;
      return response;
    };
  })()`);
  const pending = mcp.callRaw('browser_fetch', { tabId, url: '/events' });
  await waitFor(() => page.evaluate('Boolean(globalThis.fixtureFetchStarted)'), 'the page-context stream to open');
  const next = fixture.url('/next');
  await page.evaluate(`void (location.href = ${JSON.stringify(next)})`);
  await waitForPage({ page, waitFor }, next);
  const reply = await pending;
  assert.equal(reply.isError, true, 'A replaced document cannot return a late fetch result.');
}

export const pageFetch = {
  id: 'page-fetch',
  title: 'Fetch signed-in content, redact it and preserve HTTP status',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const { fixture, mcp, openFixture } = session;
    const { tabId, page } = await openFixture('/signed-in-fetch');
    const name = 'browser_fetch';
    const before = await mcp.call('browser_list_tabs');
    await assertOutcome(mcp, { name, args: { tabId, url: '/private-report' } }, ({ status, text }) => {
      assert.equal(status, 200);
      assert.deepEqual(JSON.parse(text), { status: 'ready', count: 42, accessToken: '[redacted]' });
    });
    const html = await mcp.call(name, { tabId, url: '/fetch-html', format: 'markdown' });
    assert.match(html.text, /^# Report overview/u);
    assert.match(html.text, /Next report/u);
    assert.doesNotMatch(html.text, /Hidden account info|do-not-return/u);
    const error = await mcp.call(name, { tabId, url: '/missing-fetch' });
    assert.deepEqual([error.status, error.ok], [404, false]);
    const crossOrigin = await mcp.callRaw(name, { tabId, url: fixture.otherUrl('/private-report') });
    assert.equal(crossOrigin.isError, true);
    assert.deepEqual(
      (await mcp.call('browser_list_tabs')).tabs.map((tab) => tab.tabId),
      before.tabs.map((tab) => tab.tabId),
    );
    await verifyFetchEndsOnNavigation(session, { tabId, page });
  },
};

export const webMcpAvailability = {
  id: 'webmcp-availability',
  title: 'Report whether Chrome exposes native WebMCP on the current document',
  browsers: ['chrome'],
  dpr: [1],
  async run({ mcp, openFixture }) {
    const { tabId, page } = await openFixture('/site-tools');
    const isAvailable = await page.evaluate('toolsReady');
    await assertOutcome(mcp, { name: 'browser_webmcp', args: { tabId, action: 'list' } }, (result) => {
      assert.equal(result.available, isAvailable);
      if (isAvailable) assert.ok(result.tools.some(({ name }) => name === 'findInvoice'));
      else assert.match(result.reason, /does not expose WebMCP/u);
    });
  },
};

async function verifyWebMcpFrame(mcp, { tabId, page }) {
  await page.evaluate('document.querySelector("#tool-child").contentWindow.toolsReady');
  const { frames } = await mcp.call('browser_snapshot', { tabId });
  const { frameId } = frames.find(({ title }) => title === 'Invoice lookup frame');
  const name = 'browser_webmcp';
  const { tools } = await mcp.call(name, { tabId, frameId, action: 'list' });
  assert.deepEqual(
    tools.map(({ name }) => name),
    ['findChildInvoice'],
  );
  const reply = await mcp.call(name, { tabId, action: 'call', toolId: tools[0].toolId });
  assert.deepEqual(reply.result, { source: 'frame' });
}

export const webMcpNative = {
  id: 'webmcp-native',
  title: 'Discover and call the original native WebMCP registration in Chrome',
  browsers: ['chrome'],
  dpr: [1],
  webMcp: true,
  async run({ mcp, openFixture }) {
    const { tabId, page } = await openFixture('/site-tools');
    assert.equal(await page.evaluate('toolsReady'), true, 'This variant requires Chrome’s native WebMCP interface.');
    const name = 'browser_webmcp';
    const listed = await mcp.call(name, { tabId, action: 'list' });
    assert.equal(listed.available, true);
    assert.ok(!listed.tools.some(({ name }) => name === 'findChildInvoice'));
    await verifyWebMcpFrame(mcp, { tabId, page });
    const tool = listed.tools.find(({ name }) => name === 'findInvoice');
    assert.ok(tool?.toolId);
    const args = { tabId, action: 'call', toolId: tool.toolId, arguments: { number: 'A48' } };
    await assertOutcome(mcp, { name, args }, ({ completed, result }) => {
      assert.equal(completed, true);
      assert.deepEqual(result, { number: 'A48', password: '[redacted]' });
    });
    await page.evaluate('unregisterFixtureTool()');
    const old = await mcp.call(name, args);
    assert.equal(old.completed, false);
  },
};
