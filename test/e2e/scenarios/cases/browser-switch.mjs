import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function peerEngine(browser) {
  if (browser === 'chrome' && process.env.AINSEP_FIREFOX && process.env.AINSEP_GECKODRIVER) return 'firefox';
  if (browser === 'firefox' && process.env.AINSEP_CHROME) return 'chrome';
  return browser;
}

// Saving a profile adds it to the install command while a person or test may be about to press the button beside it.
async function assertSteadyConnectButton(panel) {
  const [short, long] = await panel.evaluate(`(() => {
    document.querySelector('#pane-settings').hidden = false;
    return ['', ' --profile peer'].map((text) => {
      document.querySelector('#companion-install-profile').textContent = text;
      const { x, y, width } = document.querySelector('#connect').getBoundingClientRect();
      return { x, y, width };
    });
  })()`);
  assert.ok(short.width > 0, 'The Connect button was not laid out.');
  assert.deepEqual(long, short, 'The install command moved the Connect button.');
}

async function assertOnlyTab(mcp, { tabId, sessionKey }, url) {
  assert.deepEqual(await mcp.call('browser_list_tabs'), { tabs: [{ tabId, url }], paused: false, sessionKey });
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
    assert.notEqual(peer[route], endpoint[route], `the ${engine} peer needs its own ${route}`);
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
    assert.notEqual(second.sessionKey, first.sessionKey, 'Each browser has its own session key.');
    const grouped = await peerPanel.evaluate(`(async () => {
      const api = globalThis.browser ?? globalThis.chrome;
      const { groupId } = await api.tabs.get(${second.tabId});
      return groupId >= 0;
    })()`);
    assert.deepEqual(second, {
      sessionKey: second.sessionKey,
      tabId: second.tabId,
      url: fixture.url('/next'),
      opened: true,
      shared: true,
      grouped,
    });
    await assertOutcome(mcp, { name: 'switch_browser', args: endpoint }, async (result) => {
      assert.deepEqual(result, endpoint);
      await assertOnlyTab(mcp, first, fixture.url('/'));
    });
    assert.deepEqual(await mcp.call('switch_browser', peer), peer);
    await assertOnlyTab(mcp, second, fixture.url('/next'));
    await assertSteadyConnectButton(peerPanel);
    note(
      `One MCP connection routed to ${endpoint.browser} and ${peer.browser} while preserving each profile's tab share.`,
    );
  },
};
