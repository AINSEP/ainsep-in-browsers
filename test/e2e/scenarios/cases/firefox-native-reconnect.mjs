import assert from 'node:assert/strict';
import { observeConnection } from '../controls.mjs';
import { fixtureButton } from '../fixtures.mjs';
import { elementRef, mainFrame } from './helpers.mjs';

async function verifyReconnect(session) {
  const { panel, nativeHost, waitFor } = session;
  const pid = await nativeHost.pid();
  assert.equal(
    await observeConnection(panel),
    'Connected',
    'Firefox was not connected before terminating its native host.',
  );
  nativeHost.terminate(pid);
  // Require the panel to show the connection loss as well as recovery.
  const reconnected = await waitFor(
    async () => {
      const states = await panel.evaluate('window.fixtureConnection.states');
      const lost = states.indexOf('Disconnected');
      if (lost < 0 || !states.slice(lost + 1).includes('Connected')) return;
      const nextPid = await nativeHost.pid();
      return nextPid !== pid && nextPid;
    },
    'Firefox to show Disconnected and then Connected with a new native host PID',
    // Packaged extensions wait for a browser alarm, not a short in-memory timer.
    60_000,
  );
  assert.notEqual(reconnected, pid, 'Firefox did not start a replacement native host.');
}

async function run(session) {
  const { tabId: originalTabId } = await session.openFixture();
  elementRef(await mainFrame(session, originalTabId), fixtureButton);
  await verifyReconnect(session);

  // Native reconnection may clear the tool session's tab state. Resolve the fixture through the same MCP client.
  const { tabId } = await session.openFixture();
  const { tabs } = await session.mcp.call('browser_list_tabs', {});
  assert.ok(
    tabs.some((tab) => tab.tabId === tabId && tab.url === session.fixture.url('/')),
    'The original MCP server did not list the fixture tab after Firefox reconnected.',
  );
  elementRef(await mainFrame(session, tabId), fixtureButton);
}

export const firefoxNativeReconnect = {
  id: 'firefox-native-reconnect',
  title: 'Reconnect Firefox after native host exit and reuse the MCP server',
  browsers: ['firefox'],
  dpr: [1],
  run,
};
