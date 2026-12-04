import assert from 'node:assert/strict';
import { fixtureButton, initialOutput } from '../fixtures.mjs';

export async function fixtureRef(mcp, tabId, label) {
  const snapshot = await mcp.call('browser_snapshot', { tabId });
  const element = snapshot.frames.find(({ frameId }) => frameId === 0)?.elements.find((item) => item.label === label);
  assert.ok(element?.ref, `The main-frame snapshot did not contain a ref for "${label}".`);
  return element.ref;
}

export function clickArguments(session, tabId, ref) {
  const click = session.mcp.tools.find(({ name }) => name === 'browser_click');
  const hasGesture = Object.hasOwn(click.inputSchema.properties, 'gesture');
  assert.equal(hasGesture, session.browser === 'chrome', 'Unexpected native click capability for this browser.');
  return { tabId, ref, ...(hasGesture && { gesture: 'click' }) };
}

export function buttonRef(mcp, tabId) {
  return fixtureRef(mcp, tabId, fixtureButton);
}

export function assertToolError(result, message) {
  assert.equal(result.isError, true, `Expected an MCP tool error: ${message}`);
  assert.equal(result.content?.[0]?.text, message, 'Unexpected MCP tool error.');
}

export async function waitForPage({ page, waitFor }, url) {
  await waitFor(
    () => page.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`),
    `the fixture to finish loading ${url}`,
  );
  assert.equal(await page.evaluate('location.href'), url, 'The fixture reached the wrong history entry.');
}

export async function clickFixture(session, { tabId, page }) {
  const { browser, mcp, waitFor } = session;
  const ref = await buttonRef(mcp, tabId);
  const receipt = await mcp.call('browser_click', clickArguments(session, tabId, ref));
  assert.equal(receipt.dispatched, true, 'The click was not dispatched.');
  // Firefox uses a DOM click for element references. Chrome exposes a native gesture.
  const trusted = String(browser === 'chrome');
  const output = await waitFor(async () => {
    const text = await page.evaluate("document.querySelector('#result').textContent");
    return text !== initialOutput && text;
  }, 'the fixture button to record the click');
  assert.equal(output, trusted, `Unexpected click trust for "${fixtureButton}".`);
}
