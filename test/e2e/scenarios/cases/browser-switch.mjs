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
    const peer = await openPeer(peerEngine(browser));
    await assertOutcome(mcp, { name: 'list_connected_browsers' }, (listing) => {
      assert.deepEqual(listing.selected, endpoint);
      assert.ok(
        listing.browsers.some((item) => item.browser === endpoint.browser && item.profile === endpoint.profile),
      );
      assert.ok(listing.browsers.some((item) => item.browser === peer.browser && item.profile === peer.profile));
    });
    await assertOutcome(mcp, { name: 'select_browser', args: peer }, async (result) => {
      assert.deepEqual(result, peer);
      assert.deepEqual((await mcp.call('browser_list_tabs')).tabs, []);
    });
    const second = await mcp.call('browser_open', { url: fixture.url('/next') });
    assert.equal(second.shared, true);
    await assertOutcome(mcp, { name: 'switch_browser', args: endpoint }, async (result) => {
      assert.deepEqual(result, endpoint);
      assert.deepEqual((await mcp.call('browser_list_tabs')).tabs, [{ tabId: first.tabId, url: fixture.url('/') }]);
    });
    assert.deepEqual(await mcp.call('switch_browser', peer), peer);
    assert.deepEqual((await mcp.call('browser_list_tabs')).tabs, [{ tabId: second.tabId, url: fixture.url('/next') }]);
    note(
      `One MCP connection routed to ${endpoint.browser} and ${peer.browser} while preserving each profile's tab share.`,
    );
  },
};
