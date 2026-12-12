import assert from 'node:assert/strict';

export const autoConnectCompanion = {
  id: 'auto-connect-companion',
  title: 'Open a tab through MCP on a fresh profile without opening the sidebar',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  withoutPanel: true,
  async run({ mcp, endpoint, fixture, openFixture, panel, waitFor }) {
    assert.equal(panel, undefined, 'The harness must not open the sidebar for this scenario.');
    await waitFor(async () => {
      const { browsers } = await mcp.call('list_connected_browsers');
      return browsers.some(({ browser, profile }) => browser === endpoint.browser && profile === endpoint.profile);
    }, 'the packaged extension to connect its native companion without a sidebar');
    assert.deepEqual(await mcp.call('list_connected_browsers'), { browsers: [endpoint], selected: endpoint });
    const { tabId } = await openFixture();
    assert.deepEqual(await mcp.call('browser_list_tabs'), { tabs: [{ tabId, url: fixture.url('/') }], paused: false });
  },
};
