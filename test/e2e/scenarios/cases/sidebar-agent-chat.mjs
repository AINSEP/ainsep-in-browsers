import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';
import { panelRequest } from '../../panel-request.mjs';

const prompt = 'Read the fixture heading';
const answer = 'I read the fixture heading.';

async function roundTrip({ panel, mcp, openFixture, fixture, waitFor }) {
  const { tabId } = await openFixture();
  await mcp.call('browser_tab', { action: 'focus', tabId });
  await waitFor(
    () => panel.evaluate("!document.getElementById('pane-agents').hidden"),
    'the Agents view to open by default',
  );
  // Start the poll first to exercise delivery without waiting for its timeout.
  const inbox = assertOutcome(mcp, { name: 'browser_chat_inbox', args: { waitMs: 10_000 } }, ({ messages }) => {
    assert.equal(messages.length, 1);
    assert.deepEqual(messages[0], { id: messages[0].id, text: prompt, tabId, url: fixture.url('/') });
    assert.match(messages[0].id, /^[a-f0-9-]{36}$/u);
  });
  await panelRequest(panel.evaluate, 'agent-chat', { prompt });
  const { messages } = await inbox;
  await mcp.call('browser_snapshot', { tabId });
  await panel.evaluate("document.getElementById('agents-tab').click()");
  await waitFor(
    () =>
      panel.evaluate(
        "[...document.querySelectorAll('.agent-steps')].some(group => group.textContent.includes('Inspected the page'))",
      ),
    'an MCP step in Agents before the reply',
  );
  await panel.evaluate("document.getElementById('chat-tab').click()");
  await assertOutcome(
    mcp,
    { name: 'browser_chat_reply', args: { messageId: messages[0].id, text: answer } },
    async (result) => {
      assert.deepEqual(result, { posted: true });
      await waitFor(
        () =>
          panelRequest(panel.evaluate, 'state').then(({ chat }) =>
            chat?.messages.some(({ role, text }) => role === 'assistant' && text === answer),
          ),
        'the MCP reply in the originating window transcript',
      );
    },
  );
  assert.match(await panel.evaluate("document.querySelector('.agent-card h3').textContent"), /AINSEP agent scenarios/u);
  assert.equal(
    await panel.evaluate(`document.getElementById('prompt').disabled
      && document.getElementById('prompt').placeholder === 'Chat coming soon'
      && !document.getElementById('messages').textContent`),
    true,
  );
  assert.deepEqual(await mcp.call('browser_chat_inbox', { waitMs: 0 }), { messages: [] });
}

async function delayedClick({ mcp, openFixture, fixture, panel, waitFor }) {
  const { tabId } = await openFixture('/delayed-link');
  await mcp.call('browser_tab', { action: 'focus', tabId });
  const receipt = await mcp.call('browser_click', { tabId, selector: '#delayed-link' });
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.navigated, true);
  assert.equal(receipt.url, fixture.url('/next'));
  await waitFor(
    () =>
      panel.evaluate("document.querySelector('.agent-steps')?.textContent.includes('Clicked “Open the next fixture”')"),
    'the labeled link click in Agents',
  );
}

export const sidebarAgentChat = {
  id: 'sidebar-agent-chat',
  title: 'Keep MCP inbox and replies working with Chat disabled and show live browser steps',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run: roundTrip,
};

export const clickNavigation = {
  id: 'click-navigation-receipt',
  title: 'Report a link navigation that commits after the click',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run: delayedClick,
};
