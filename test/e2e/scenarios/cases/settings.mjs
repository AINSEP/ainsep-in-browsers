import assert from 'node:assert/strict';
import { panelRequest } from '../../panel-request.mjs';
import { assertOutcome } from './helpers.mjs';

function callSettings(mcp, args, check) {
  return assertOutcome(mcp, { name: 'browser_settings', args }, check);
}

// The runner collects evidence from one set, which only its own client carries.
async function openClient({ mcp, openMcp }) {
  const client = await openMcp();
  client.evidence = mcp.evidence;
  return client;
}

function checkInitialSettings(reply) {
  assert.equal(reply.action, 'get');
  assert.equal(typeof reply.version, 'string');
  assert.notEqual(reply.version, '');
  assert.notEqual(reply.version, 'unavailable');
  assert.equal(typeof reply.companion.profile, 'string');
  assert.notEqual(reply.companion.profile, 'unavailable');
  assert.ok(['agents', 'chat'].includes(reply.sidebar.mainTab));
  assert.ok(Array.isArray(reply.agents));
  const self = reply.agents.find((agent) => agent.self);
  assert.equal(self?.agentId, reply.session.agentId);
}

function defaultsFrom(initial) {
  return {
    language: initial.sidebar.language,
    appearance: initial.sidebar.appearance,
    enabled: initial.alerts.enabled,
    mainTab: initial.sidebar.mainTab,
  };
}

function alternatePreferences(initial) {
  return {
    language: initial.sidebar.language === 'en' ? 'browser' : 'en',
    appearance: initial.sidebar.appearance === 'dark' ? 'light' : 'dark',
    enabled: !initial.alerts.enabled,
    mainTab: initial.sidebar.mainTab === 'chat' ? 'agents' : 'chat',
  };
}

async function applyPreferences(mcp, values) {
  await callSettings(mcp, { action: 'set_language', language: values.language }, (reply) =>
    assert.deepEqual(reply, { action: 'set_language', language: values.language, saved: true }),
  );
  await callSettings(mcp, { action: 'set_appearance', appearance: values.appearance }, (reply) =>
    assert.deepEqual(reply, { action: 'set_appearance', appearance: values.appearance, saved: true }),
  );
  await callSettings(mcp, { action: 'set_alerts', enabled: values.enabled }, (reply) => {
    assert.equal(reply.action, 'set_alerts');
    assert.equal(reply.enabled, values.enabled);
    assert.equal(reply.saved, true);
  });
  await callSettings(mcp, { action: 'set_main_tab', mainTab: values.mainTab }, (reply) =>
    assert.deepEqual(reply, { action: 'set_main_tab', mainTab: values.mainTab, saved: true }),
  );
}

async function verifyPreferences(mcp, expected) {
  await callSettings(mcp, { action: 'get' }, (reply) => {
    assert.equal(reply.action, 'get');
    assert.equal(reply.sidebar.language, expected.language);
    assert.equal(reply.sidebar.appearance, expected.appearance);
    assert.equal(reply.alerts.enabled, expected.enabled);
    assert.equal(reply.sidebar.mainTab, expected.mainTab);
  });
}

async function stopPeerAgent({ mcp }, { firstTab, peerTab }) {
  const before = await callSettings(mcp, { action: 'get' }, (reply) => {
    assert.ok(reply.agents.some((agent) => !agent.self && agent.tabIds.includes(peerTab)));
  });
  const peerAgent = before.agents.find((agent) => !agent.self && agent.tabIds.includes(peerTab));
  await callSettings(mcp, { action: 'stop_agent', agentId: peerAgent.agentId }, (reply) => {
    assert.deepEqual(reply, {
      action: 'stop_agent',
      agentId: peerAgent.agentId,
      accepted: true,
      releasedTabs: peerAgent.tabIds.length,
      selfStopped: false,
    });
  });
  await callSettings(mcp, { action: 'get' }, (reply) => {
    assert.equal(
      reply.agents.some((agent) => agent.agentId === peerAgent.agentId),
      false,
    );
    const self = reply.agents.find((agent) => agent.self);
    assert.deepEqual(self?.tabIds, [firstTab]);
  });
  assert.deepEqual(
    (await mcp.call('browser_list_tabs')).tabs.map(({ tabId }) => tabId),
    [firstTab],
  );
}

function checkStopAllReceipt(reply) {
  assert.equal(reply.action, 'stop_all');
  assert.equal(reply.accepted, true);
  assert.equal(reply.selfStopped, true);
  // The caller, the stopped peer (its later call started a fresh session) and the second peer.
  assert.equal(reply.agents, 3);
  assert.equal(reply.releasedTabs, 2);
  assert.equal(reply.schedulesPaused, true);
}

async function verifyStopAllEffects(context, tabIds) {
  const { agents, handoffs, workflows } = await panelRequest(context.panel.evaluate, 'state');
  assert.deepEqual(agents, []);
  assert.deepEqual(handoffs, []);
  assert.equal(workflows.paused, true);
  const fresh = await openClient(context);
  const { tabs } = await fresh.call('browser_list_tabs', { all: true });
  for (const tabId of tabIds) {
    const tab = tabs.find((entry) => entry.tabId === tabId);
    assert.ok(tab, 'The stopped session left its page open.');
    assert.equal(tab.sharedWith, undefined, 'The stopped session released its tab.');
  }
  await callSettings(fresh, { action: 'get' }, (reply) => {
    assert.equal(reply.action, 'get');
    assert.equal(reply.workflows.schedulesPaused, true);
    assert.equal(
      reply.agents.some((agent) => agent.tabIds.length > 0),
      false,
    );
  });
}

const settingsPreferences = {
  id: 'settings-preferences',
  title: 'Read and update browser settings, then restore defaults',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, openFixture }) {
    await openFixture();
    const initial = await callSettings(mcp, { action: 'get' }, checkInitialSettings);
    const defaults = defaultsFrom(initial);
    const updated = alternatePreferences(initial);
    try {
      await applyPreferences(mcp, updated);
      await verifyPreferences(mcp, updated);
    } finally {
      await applyPreferences(mcp, defaults);
    }
    await verifyPreferences(mcp, defaults);
  },
};

const settingsAgentStop = {
  id: 'settings-agent-stop',
  title: 'Stop a peer agent and stop all agents through browser_settings',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(context) {
    const { mcp, openFixture, panel, fixture } = context;
    const { tabId: firstTab } = await openFixture();
    const peer = await openClient(context);
    const { tabId: peerTab } = await peer.call('browser_open', { url: fixture.url('/next') });
    await stopPeerAgent(context, { firstTab, peerTab });
    await assert.rejects(peer.call('browser_page_text', { tabId: peerTab }));
    const before = await panelRequest(panel.evaluate, 'state');
    assert.equal(before.workflows.paused, false, 'Schedules start unpaused before stop_all.');
    const peerTwo = await openClient(context);
    const { tabId: peerTwoTab } = await peerTwo.call('browser_open', { url: fixture.url('/next') });
    const sharedTabs = [firstTab, peerTwoTab];
    await callSettings(mcp, { action: 'stop_all' }, checkStopAllReceipt);
    await verifyStopAllEffects(context, sharedTabs);
  },
};

export const settingsCases = [settingsPreferences, settingsAgentStop];
