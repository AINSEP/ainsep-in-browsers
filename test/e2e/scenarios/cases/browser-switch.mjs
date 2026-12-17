import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function peerEngine(browser) {
  if (browser === 'chrome' && process.env.AINSEP_FIREFOX && process.env.AINSEP_GECKODRIVER) return 'firefox';
  if (browser === 'firefox' && process.env.AINSEP_CHROME) return 'chrome';
  return browser;
}

export const browserSwitch = {
  id: 'browser-switch',
  title: 'Discover, select and switch connected profiles in one MCP session',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ browser, mcp, fixture, endpoint, openPeer, openFixture, note }) {
    const first = await openFixture();
    const engine = peerEngine(browser);
    if (process.env.AINSEP_REQUIRE_PEER) assert.notEqual(engine, browser);
    const { endpoint: peer, panel: peerPanel } = await openPeer(engine);
    const route = engine === browser ? 'profile' : 'browser';
    assert.notEqual(peer[route], endpoint[route], `the peer of ${engine} is a distinct ${route} route`);
    await assertOutcome(mcp, { name: 'list_connected_browsers' }, (listing) => {
      const byRoute = (left, right) =>
        left.browser.localeCompare(right.browser) || left.profile.localeCompare(right.profile);
      assert.deepEqual(
        { ...listing, browsers: listing.browsers.toSorted(byRoute) },
        { selected: endpoint, browsers: [endpoint, peer].toSorted(byRoute) },
      );
    });
    await assertOutcome(mcp, { name: 'select_browser', args: peer }, async (result) => {
      assert.deepEqual(result, peer);
      assert.deepEqual(await mcp.call('browser_list_tabs'), { tabs: [], paused: false });
    });
    const second = await mcp.call('browser_open', { url: fixture.url('/next') });
    assert.ok(Number.isInteger(second.tabId));
    const grouped = await peerPanel.evaluate(`(async () => {
      const api = globalThis.browser ?? globalThis.chrome;
      const { groupId } = await api.tabs.get(${second.tabId});
      return groupId >= 0;
    })()`);
    assert.deepEqual(second, {
      tabId: second.tabId,
      url: fixture.url('/next'),
      opened: true,
      shared: true,
      grouped,
    });
    await assertOutcome(mcp, { name: 'switch_browser', args: endpoint }, async (result) => {
      assert.deepEqual(result, endpoint);
      assert.deepEqual(await mcp.call('browser_list_tabs'), {
        tabs: [{ tabId: first.tabId, url: fixture.url('/') }],
        paused: false,
      });
    });
    assert.deepEqual(await mcp.call('switch_browser', peer), peer);
    assert.deepEqual(await mcp.call('browser_list_tabs'), {
      tabs: [{ tabId: second.tabId, url: fixture.url('/next') }],
      paused: false,
    });
    note(
      `One MCP connection routed to ${endpoint.browser} and ${peer.browser} while preserving each profile's tab share.`,
    );
  },
};
