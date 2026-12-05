import assert from 'node:assert/strict';
import test from 'node:test';
import { createController } from '../../../../src/core/controller/index.js';
import { noteAgentStep } from '../../../../src/core/controller/agent-steps.js';

test('only the owning MCP client logs steps on the shared tab', (t) => {
  const step = t.mock.fn(async () => {});
  const owner = 'agent:mcp';
  const state = { owner, agent: true, windowId: 4, refs: new Map([['ref', { label: 'Open notes' }]]) };
  const context = { tabs: new Map([[7, state]]), clients: new Map([[owner, 'Fixture agent']]), agentChat: { step } };
  const note = (name, input) => noteAgentStep(context, owner, { name, input: { tabId: 7, ...input } });
  noteAgentStep({ ...context, agentChat: undefined }, owner, {});
  note('browser_click', { tabId: 8 });
  noteAgentStep(context, 'agent:other', { name: 'browser_click', input: { tabId: 7 } });
  state.windowId = undefined;
  note('browser_click');
  state.windowId = 4;

  note('browser_click', { ref: 'ref' });
  note('browser_click', { selector: '#link' });
  note('browser_click');
  note('browser_open', { url: 'https://fixture.test/next' });
  note('browser_navigate', { url: 'not a URL' });
  note('browser_snapshot');
  note('browser_list_attachments');
  assert.deepEqual(
    step.mock.calls.map((call) => call.arguments),
    [
      'Clicked “Open notes”',
      'Clicked “#link”',
      'Clicked an element',
      'Opened fixture.test',
      'Opened a page',
      'Inspected the page',
      'list attachments',
    ].map((text) => [4, { agent: 'Fixture agent', text }]),
  );
});

test('an activity storage error does not reject the tool call', async (t) => {
  const step = t.mock.fn(async () => {
    throw new Error('Storage unavailable');
  });
  const state = { owner: 'agent:one', agent: true, windowId: 1 };
  noteAgentStep({ tabs: new Map([[7, state]]), clients: new Map(), agentChat: { step } }, state.owner, {
    name: 'browser_snapshot',
    input: { tabId: 7 },
  });
  await Promise.resolve();
  assert.equal(step.mock.callCount(), 1);
});

test('only connected MCP sessions can call chat tools on a controller with the chat port', async (t) => {
  const noChat = createController({ browser: {} });
  const agent = 'agent:fixture';
  noChat.connect(agent, 'Fixture agent');
  await assert.rejects(noChat.call(agent, 'browser_chat_inbox'), /only available to connected MCP clients/u);

  const call = t.mock.fn(async () => ({ messages: [] }));
  const controller = createController({ browser: {}, agentChat: { call } });
  controller.connect(agent, 'Fixture agent');
  assert.deepEqual(await controller.call(agent, 'browser_chat_inbox'), { messages: [] });
  const [request] = call.mock.calls[0].arguments;
  assert.equal(request.agent, 'Fixture agent');
  assert.ok(request.signal instanceof AbortSignal);
});
