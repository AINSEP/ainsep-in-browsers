import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function subscriptionEntries(mcp, subscriptionId) {
  return mcp.notifications.filter(({ data }) => data.subscriptionId === subscriptionId).map(({ data }) => data);
}

async function run({ mcp, openMcp, openFixture, waitFor }) {
  const { tabId, page } = await openFixture();
  const peer = await openMcp();
  await peer.call('browser_list_tabs');
  assert.deepEqual(mcp.logging, {});
  await mcp.setLogLevel('info');
  const subscribed = await assertOutcome(
    mcp,
    {
      name: 'browser_console',
      args: { tabId, action: 'subscribe', pattern: 'live-console-fixture', onlyErrors: true },
    },
    ({ tracking, subscriptionId }) => {
      assert.ok(tracking);
      assert.ok(subscriptionId);
    },
  );
  const { subscriptionId, nextSequence } = subscribed;
  await page.evaluate(`(() => {
    console.error('live-console-fixture first', { password: 'fake-console-password' });
    console.error('live-console-fixture second');
    return true;
  })()`);
  await mcp.call('browser_page_metrics', { tabId });
  const events = await waitFor(() => {
    const entries = subscriptionEntries(mcp, subscriptionId);
    return entries.length >= 2 && entries;
  }, 'two MCP console log notifications');
  assert.ok(events[0].text.includes('first'));
  assert.ok(events[1].text.includes('second'));
  assert.ok(events[0].sequence < events[1].sequence);
  assert.ok(
    events.every(({ text, untrustedPageContent }) => !text.includes('fake-console-password') && untrustedPageContent),
  );
  const read = await mcp.call('browser_console', { tabId, after: nextSequence, onlyErrors: true });
  assert.equal(read.generation, subscribed.generation);
  assert.deepEqual(
    read.entries.filter(({ text }) => text.includes('live-console-fixture')).map(({ sequence }) => sequence),
    events.map(({ sequence }) => sequence),
  );
  assert.deepEqual(subscriptionEntries(peer, subscriptionId), []);
  assert.equal((await mcp.call('browser_console', { tabId, action: 'unsubscribe', subscriptionId })).removed, true);
  await page.evaluate(`console.error('live-console-fixture after unsubscribe')`);
  await mcp.call('browser_console', { tabId, action: 'read' });
  assert.equal(subscriptionEntries(mcp, subscriptionId).length, 2);
  peer.close();
}

export const liveConsole = {
  id: 'live-console',
  title: 'Deliver ordered redacted console events over MCP',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
