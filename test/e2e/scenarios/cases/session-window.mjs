import assert from 'node:assert/strict';

const api = '(globalThis.browser ?? globalThis.chrome)';
const windowOf = (panel, tabId) => panel.evaluate(`${api}.tabs.get(${tabId}).then(({ windowId }) => windowId)`);

async function openSecondWindow(panel) {
  return panel.evaluate(`${api}.windows.create({ url: 'about:blank', focused: true }).then(({ id, tabs }) => ({
    id, tabId: tabs[0].id,
  }))`);
}

export const sessionWindow = {
  id: 'session-window',
  title: "Open tabs in the session's window and keep a window open when its last tab closes",
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, panel, openFixture, waitFor, note }) {
    const first = await openFixture('/form');
    const home = await windowOf(panel, first.tabId);
    const other = await openSecondWindow(panel);
    assert.notEqual(other.id, home);
    const second = await openFixture('/form');
    assert.equal(await windowOf(panel, second.tabId), home, 'the tab opened in the window the user moved to');
    await mcp.call('browser_tab', { action: 'focus', tabId: first.tabId });

    // Leave one shared tab in the other window, then close it as the agent.
    await panel.evaluate(`${api}.tabs.move(${second.tabId}, { windowId: ${other.id}, index: -1 })`);
    await panel.evaluate(`${api}.tabs.remove(${other.tabId})`);
    const inOther = () =>
      panel.evaluate(`${api}.tabs.query({ windowId: ${other.id} }).then((tabs) => tabs.map(({ id }) => id))`);
    await waitFor(async () => (await inOther()).length === 1, 'the shared tab to be the only one in its window');
    await mcp.call('browser_tab', { action: 'focus', tabId: second.tabId });
    const { tabs: listed } = await mcp.call('browser_list_tabs', { all: true });
    assert.deepEqual(
      listed.filter(({ active }) => active).map(({ tabId }) => tabId),
      [second.tabId],
    );
    assert.deepEqual(await mcp.call('browser_tab', { tabId: second.tabId, action: 'close' }), {
      tabId: second.tabId,
      disposed: true,
    });
    const left = await inOther();
    assert.equal(left.length, 1, 'closing the last tab closed its window');
    assert.notEqual(left[0], second.tabId);
    note(
      'Only the focused window’s selected page was marked active. Closing that window’s last tab left an empty one.',
    );
  },
};
