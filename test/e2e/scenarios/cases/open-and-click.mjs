import assert from 'node:assert/strict';
import { fixtureButton, initialOutput } from '../fixtures.mjs';
import { toolContent } from '../mcp.mjs';
import { actCall, buttonRef, clickArguments } from './helpers.mjs';

async function run(session) {
  const { mcp, page, panel } = session;
  assert.equal(await panel.evaluate("document.querySelector('#connection-status').textContent"), 'Connected');
  const { tabId } = await session.openFixture();
  const ref = await buttonRef(mcp, tabId);
  const raw = await actCall(session, 'browser_click', {
    args: clickArguments(session, tabId, ref),
    description: fixtureButton,
  });
  assert.equal(toolContent('browser_click', raw)?.dispatched, true, 'The click was not dispatched.');
  // Firefox's descriptor-based click uses the DOM click path. Chrome exposes a native gesture.
  const trusted = String(session.browser === 'chrome');
  const output = await session.waitFor(async () => {
    const text = await page.evaluate("document.querySelector('#result').textContent");
    return text !== initialOutput && text;
  }, 'the fixture button to record the click');
  assert.equal(output, trusted, 'Unexpected click trust.');
}

export const openAndClick = {
  id: 'open-and-click',
  title: 'Open the fixture for the agent and click a button',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
