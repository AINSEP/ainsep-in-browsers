import assert from 'node:assert/strict';

const prompt = 'Read the fixture heading';
const answer = 'I read the fixture heading.';

async function roundTrip({ panel, mcp, openFixture, fixture, waitFor }) {
  const { tabId } = await openFixture();
  await mcp.call('browser_tab', { action: 'focus', tabId });
  await waitFor(
    () => panel.evaluate("document.querySelector('#model-label').textContent === 'Connected agent (MCP)'"),
    'the connected agent to become the default',
  );
  // Start the poll first to exercise delivery without waiting for its timeout.
  const inbox = mcp.call('browser_chat_inbox', { waitMs: 10_000 });
  await panel.evaluate(`(() => {
    document.querySelector('#prompt').value = ${JSON.stringify(prompt)};
    document.querySelector('#prompt-form').requestSubmit();
  })()`);
  const { messages } = await inbox;
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0], { id: messages[0].id, text: prompt, tabId, url: fixture.url('/') });
  assert.match(messages[0].id, /^[a-f0-9-]{36}$/u);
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
  assert.deepEqual(await mcp.call('browser_chat_reply', { messageId: messages[0].id, text: answer }), { posted: true });
  await waitFor(
    () =>
      panel.evaluate(
        `document.querySelector('[data-role=assistant]')?.textContent.includes(${JSON.stringify(answer)})`,
      ),
    'the MCP reply in Chat',
  );
  assert.match(await panel.evaluate("document.querySelector('.agent-card h3').textContent"), /AINSEP agent scenarios/u);
  assert.equal(
    await panel.evaluate("document.querySelector('#messages').textContent.includes('Inspected the page')"),
    false,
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
  title: 'Receive and answer a sidebar message and show live browser steps',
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
