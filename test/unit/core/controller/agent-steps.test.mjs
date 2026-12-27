import assert from 'node:assert/strict';
import test from 'node:test';
import { createController } from '../../../../src/core/controller/index.js';
import { agentFeed, noteAgentStep } from '../../../../src/core/controller/agent-steps.js';

test('the live feed keeps same-name clients separate and records only their own steps', (t) => {
  const onChange = t.mock.fn();
  const owner = 'agent:mcp';
  const other = 'agent:other';
  const state = {
    owner,
    agent: true,
    acting: 1,
    origin: 'https://fixture.test',
    refs: new Map([['ref', { label: 'Open notes' }]]),
  };
  const context = {
    tabs: new Map([
      [7, state],
      [8, { owner: 'sidebar', agent: false }],
    ]),
    clients: new Map([
      [owner, 'Fixture agent'],
      [other, 'Fixture agent'],
      ['sidebar', 'Sidebar'],
    ]),
    agentSteps: new Map(),
    agentColors: new Map([
      [owner, 'accent'],
      [other, 'amber'],
    ]),
    browser: {},
    follow: { owner },
    onChange,
  };
  const note = (name, input) => noteAgentStep(context, owner, { name, input: { tabId: 7, ...input } });
  note('browser_click', { tabId: 9 });
  note('browser_click', { tabId: 8 });
  noteAgentStep(context, other, { name: 'browser_click', input: { tabId: 7 } });
  note('browser_click', { ref: 'ref' });
  note('browser_click', { selector: '#link' });
  state.refs.set('secret', { label: 'Sensitive field' });
  note('browser_click', { ref: 'secret' });
  note('browser_click');
  note('browser_open', { url: 'https://fixture.test/next' });
  note('browser_navigate', { url: 'not a URL' });
  note('browser_snapshot');
  note('browser_list_attachments');
  const [first, second] = agentFeed(context);
  assert.equal(first.id, owner);
  assert.equal(first.acting, true);
  assert.equal(first.following, true);
  assert.deepEqual(first.tabs, [{ tabId: 7, origin: state.origin }]);
  assert.deepEqual(first.steps, [
    { key: 'stepClickNamed', values: { label: 'Open notes' } },
    { key: 'stepClickNamed', values: { label: '#link' } },
    { key: 'stepClickSensitive' },
    { key: 'stepClick' },
    { key: 'stepOpenSite', values: { site: 'fixture.test' } },
    { key: 'stepOpenPage' },
    { key: 'stepInspect' },
    { key: 'stepListFiles' },
  ]);
  assert.equal(onChange.mock.callCount(), first.steps.length);
  assert.deepEqual(second, {
    id: other,
    label: 'Fixture agent',
    color: 'amber',
    tabs: [],
    steps: [],
    acting: false,
    following: false,
  });
  assert.equal(agentFeed(context).length, 2);
});

test('only connected MCP sessions can call chat tools on a controller with the chat port', async (t) => {
  const noChat = createController({ browser: {} });
  const agent = 'agent:fixture';
  noChat.connect(agent, 'Fixture agent');
  await assert.rejects(noChat.call(agent, 'browser_chat_inbox'), /only available to connected MCP clients/u);

  const call = t.mock.fn(async () => ({ messages: [] }));
  const controller = createController({ browser: {}, agentChat: { call } });
  await assert.rejects(controller.call(agent, 'browser_chat_inbox'), /disconnected/i);
  controller.connect('sidebar', 'Fixture sidebar');
  await assert.rejects(controller.call('sidebar', 'browser_chat_inbox'), /only available to connected MCP clients/u);
  assert.equal(call.mock.callCount(), 0, 'rejected sessions make no chat requests');
  controller.connect(agent, 'Fixture agent');
  const cancellation = new AbortController();
  const args = { waitMs: 0 };
  assert.deepEqual(await controller.call(agent, 'browser_chat_inbox', { args, signal: cancellation.signal }), {
    messages: [],
  });
  assert.deepEqual(await controller.call(agent, 'browser_chat_inbox'), { messages: [] });
  assert.equal(call.mock.callCount(), 2);
  const [[explicit], [implicit]] = call.mock.calls.map(({ arguments: forwarded }) => forwarded);
  const request = { agent: 'Fixture agent', owner: agent, name: 'browser_chat_inbox', input: args };
  assert.deepEqual(explicit, { ...request, signal: cancellation.signal });
  assert.deepEqual(implicit, { ...request, input: {}, signal: implicit.signal });
  assert.ok(implicit.signal instanceof AbortSignal);
  assert.equal(implicit.signal.aborted, false);
  assert.notEqual(implicit.signal, cancellation.signal);
});

test('agent tab icons update without invalidating a shared document', async (t) => {
  const agent = 'agent:icons';
  const url = 'https://fixture.test/page';
  const tab = { id: 7, url };
  const invalidated = t.mock.fn();
  const controller = createController(
    {
      browser: {
        tab: async () => tab,
        hasAccess: async () => true,
        tabIcon: (current) => current.favIconUrl,
      },
    },
    { onInvalidated: invalidated },
  );
  controller.connect(agent, 'Icons agent');
  await controller.share({ owner: agent, panel: agent, tabId: tab.id, origin: new URL(url).origin });
  const listed = () => controller.stateFor(agent).agents[0].tabs[0];
  assert.equal(listed().icon, undefined);
  controller.tabChanged(7, { favIconUrl: 'data:image/png;base64,AQID' });
  assert.equal(listed().icon, 'data:image/png;base64,AQID');
  assert.equal(invalidated.mock.callCount(), 0);
  controller.tabChanged(7, { url: `${url}#section` });
  assert.equal(listed().icon, 'data:image/png;base64,AQID', 'a move within the site keeps its icon');
  controller.tabChanged(7, { url: 'https://new.fixture.test/' });
  assert.equal(listed().origin, 'https://new.fixture.test');
  assert.equal(listed().icon, undefined);
  assert.equal(invalidated.mock.callCount(), 2);
});

test('an icon reported while access is being checked is kept', async () => {
  const agent = 'agent:icons';
  const tab = { id: 7, url: 'https://fixture.test/page', status: 'complete' };
  const icon = 'data:image/png;base64,AQID';
  let report = icon;
  // The browser reports the icon after the tab was read and before that read is stored.
  const hasAccess = async () => {
    controller.tabChanged(tab.id, { favIconUrl: report });
    controller.tabChanged(8, { favIconUrl: 'data:image/png;base64,b3RoZXI=' });
    return true;
  };
  const browser = { tab: async () => tab, hasAccess, tabIcon: (current) => current.favIconUrl };
  // No activity timer: the test ends without waiting for the tab's glow to linger.
  const controller = createController({ browser }, { setTimeout: () => 0 });
  controller.connect(agent, 'Icons agent');
  await controller.share({ owner: agent, panel: agent, tabId: tab.id, origin: new URL(tab.url).origin });
  const listed = () => controller.stateFor(agent).agents[0].tabs[0];
  assert.equal(listed().icon, icon, 'the tab had no grant when its icon arrived');
  report = 'data:image/png;base64,bmV3';
  await controller.call(agent, 'browser_list_attachments', { args: { tabId: tab.id } });
  assert.equal(listed().icon, report, 'an older tab read does not replace a newer icon');
});

test('agent colours stay stable across views and another agent disconnecting', () => {
  const controller = createController({ browser: {} });
  const palette = (panel) => Object.fromEntries(controller.stateFor(panel).agents.map(({ id, color }) => [id, color]));
  controller.connect('panel:sidebar', 'Sidebar');
  for (const id of ['agent:a', 'agent:b', 'agent:c']) controller.connect(id, 'Fixture agent');
  const expected = { 'agent:a': 'accent', 'agent:b': 'amber', 'agent:c': 'green' };
  assert.deepEqual(palette('panel:sidebar'), expected);
  assert.deepEqual(palette('panel:another'), expected);
  controller.disconnect('agent:b');
  controller.connect('agent:d', 'Another agent');
  controller.connect('agent:a', 'Renamed agent');
  assert.deepEqual(palette('panel:another'), { 'agent:a': 'accent', 'agent:c': 'green', 'agent:d': 'amber' });
});
