import assert from 'node:assert/strict';
import { assertToolError, handoffPending } from './helpers.mjs';

const tabsApi = '(globalThis.browser ?? globalThis.chrome).tabs';
const openTab = "document.querySelector('#handoffs button.request-site')";
const clearedCards = "document.querySelector('#handoffs').hidden";

// The person looks at another tab, so the request waits on a tab behind.
async function lookAway({ panel, waitFor }, { tabId, front }) {
  await panel.evaluate(`${tabsApi}.update(${front}, { active: true }).then(() => true)`);
  await waitFor(
    () => panel.evaluate(`Boolean(${openTab}?.textContent.endsWith('Tab ${tabId}'))`),
    'the card to name the tab that is waiting behind',
  );
}

async function resumeItself(session, ids) {
  const { mcp, panel, waitFor } = session;
  const { tabId } = ids;
  const handoff = (action, args) => mcp.call('browser_handoff', { action, ...args });
  await handoff('request', { tabId, reason: 'verification' });
  await lookAway(session, ids);
  await panel.click('#handoffs button.request-site');
  await waitFor(
    () => panel.evaluate(`${tabsApi}.get(${tabId}).then((tab) => tab.active)`),
    'the card to open the waiting tab',
  );
  const waiting = handoff('wait', { tabId });
  assertToolError(await mcp.callRaw('browser_snapshot', { tabId }), handoffPending);
  // Resuming the session does not end a request on a tab.
  assert.deepEqual(await handoff('resume_task'), { paused: false });
  assertToolError(await mcp.callRaw('browser_snapshot', { tabId }), handoffPending);
  assert.deepEqual(await handoff('resume', { tabId }), { tabId, status: 'ready' });
  assert.deepEqual(await waiting, { tabId, status: 'ready' });
  // A card left on screen would be taken for the next request.
  await waitFor(() => panel.evaluate(clearedCards), 'the cleared card');
  await mcp.call('browser_snapshot', { tabId });
}

async function continueFromBehind(session, ids) {
  const { mcp, panel, waitFor } = session;
  const { tabId } = ids;
  await mcp.call('browser_handoff', { tabId, action: 'request', reason: 'sensitive_input' });
  await lookAway(session, ids);
  const waiting = mcp.call('browser_handoff', { tabId, action: 'wait' });
  await panel.click('#handoffs button', { label: 'Continue' });
  assert.deepEqual(await waiting, { tabId, status: 'ready' });
  await waitFor(() => panel.evaluate(clearedCards), 'the cleared card');
  await mcp.call('browser_snapshot', { tabId });
}

async function run(session) {
  const front = await session.panel.evaluate(
    `${tabsApi}.query({ active: true, currentWindow: true }).then(([tab]) => tab.id)`,
  );
  const { tabId } = await session.openFixture();
  await resumeItself(session, { tabId, front });
  await continueFromBehind(session, { tabId, front });
}

export const backgroundHandoff = {
  id: 'background-handoff',
  title: 'Answer a handoff from the sidebar while another tab is in front',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
