import assert from 'node:assert/strict';
import { panelRequest } from '../../panel-request.mjs';
import { assertToolError } from './helpers.mjs';

const reconnectProfile = 'transition';

async function stopOne({ mcp, panel, fixture }, peer) {
  const { tabId, sessionKey } = await peer.call('browser_open', { url: fixture.url('/next') });
  const { agents } = await panelRequest(panel.evaluate, 'state');
  const agent = agents.find(({ tabs }) => tabs.some((tab) => tab.tabId === tabId));
  assert.ok(agent, 'The connected idle session appears in the sidebar.');
  assert.deepEqual(await panelRequest(panel.evaluate, 'stop-agent', { owner: agent.id }), { accepted: true });
  await assert.rejects(mcp.call('browser_request_tab', { sessionKey }), /session was stopped/);
  return tabId;
}

async function stopAll({ panel, mcp, waitFor }, { peer, peerTab, firstTab }) {
  await peer.call('browser_request_tab', { tabId: peerTab });
  await peer.call('browser_handoff', { action: 'request', tabId: peerTab, reason: 'login' });
  const waiting = peer.callRaw('browser_handoff', { action: 'wait', tabId: peerTab });
  // The next reply on the same socket confirms the waiting call has been delivered to the browser.
  await peer.call('browser_list_tabs');
  await waitFor(() => panel.evaluate("!document.querySelector('#stop').hidden"), 'Stop all to appear for idle agents');
  const counts = await panelRequest(panel.evaluate, 'stop');
  assert.equal(counts.agents, 2);
  assertToolError(await waiting, 'This browser session was stopped.');
  const { agents, handoffs, workflows } = await panelRequest(panel.evaluate, 'state');
  assert.deepEqual(agents, []);
  assert.deepEqual(handoffs, []);
  assert.equal(workflows.paused, true);
  const { tabs } = await mcp.call('browser_list_tabs', { all: true });
  for (const tabId of [firstTab, peerTab]) {
    const tab = tabs.find((entry) => entry.tabId === tabId);
    assert.ok(tab, 'The stopped session left its page open.');
    assert.equal(tab.sharedWith, undefined, 'The stopped session released its tab.');
  }
}

async function saveProfile({ mcp, panel, endpoint, waitFor, fixture }) {
  const profile = reconnectProfile;
  assert.deepEqual(await panelRequest(panel.evaluate, 'companion-profile', { profile }), {
    previousProfile: '',
    profile,
    saved: true,
    reconnecting: true,
    connectionWillClose: true,
  });
  const next = { ...endpoint, profile };
  await waitFor(async () => {
    const { browsers } = await mcp.call('list_connected_browsers');
    return browsers.length === 1 && browsers[0].browser === next.browser && browsers[0].profile === profile;
  }, 'the new profile to replace the old discovery endpoint');
  assert.deepEqual(await mcp.call('select_browser', next), next);
  const { tabId } = await mcp.call('browser_open', { url: fixture.url('/next') });
  assert.match((await mcp.call('browser_page_text', { tabId })).text, /Next fixture page/);
}

export const nativeTransition = {
  id: 'native-transition',
  title: 'Stop idle and waiting sessions, then reconnect the sidebar to a new profile',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  reconnectProfile,
  async run(context) {
    const { mcp, openMcp, openFixture } = context;
    const { tabId: firstTab } = await openFixture();
    const peer = await openMcp();
    const peerTab = await stopOne(context, peer);
    assert.deepEqual(
      (await mcp.call('browser_list_tabs')).tabs.map(({ tabId }) => tabId),
      [firstTab],
    );
    await stopAll(context, { peer, peerTab, firstTab });
    await saveProfile(context);
  },
};
