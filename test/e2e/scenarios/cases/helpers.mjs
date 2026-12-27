import assert from 'node:assert/strict';
import { fixtureButton, initialOutput } from '../fixtures.mjs';

export async function assertOutcome(mcp, { name, args, raw, meta }, check) {
  try {
    const result = await (raw ? mcp.callRaw(name, args, meta) : mcp.call(name, args));
    if (raw) assert.notEqual(result.isError, true, result.content?.[0]?.text);
    await check(result);
    mcp.evidence.add(name);
    return result;
  } catch (error) {
    throw new Error(`${name}: ${error.message}`, { cause: error });
  }
}

export async function fixtureRef(mcp, tabId, label) {
  const snapshot = await mcp.call('browser_snapshot', { tabId });
  const element = snapshot.frames.find(({ frameId }) => frameId === 0)?.elements.find((item) => item.label === label);
  assert.ok(element?.ref, `The main-frame snapshot did not contain a ref for "${label}".`);
  return element.ref;
}

export function buttonRef(mcp, tabId) {
  return fixtureRef(mcp, tabId, fixtureButton);
}

export const notSharedMessage =
  'This tab is not shared with your session. Call browser_request_tab with its tabId to use it.';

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

export function elementRef(frame, label) {
  const element = frame?.elements.find((item) => item.label === label);
  assert.ok(element?.ref, `Expected a reference for "${label}" in snapshot frame ${frame?.frameId}.`);
  return element.ref;
}
export async function mainFrame(session, tabId) {
  const { frames } = await session.mcp.call('browser_snapshot', { tabId });
  const frame = frames.find(({ frameId }) => frameId === 0);
  assert.ok(frame, 'The snapshot did not contain the main frame.');
  return frame;
}

export async function clickFixture(session, { tabId, page }) {
  const { browser, mcp, waitFor } = session;
  const ref = await buttonRef(mcp, tabId);
  await assertOutcome(mcp, { name: 'browser_click', args: { tabId, ref, gesture: 'click' } }, async (receipt) => {
    assert.equal(receipt.dispatched, true, 'The click was not dispatched.');
    // Chrome dispatches trusted pointer events. Firefox dispatches synthetic pointer events.
    const trusted = String(browser === 'chrome');
    const output = await waitFor(async () => {
      const text = await page.evaluate("document.querySelector('#result').textContent");
      return text !== initialOutput && text;
    }, 'the fixture button to record the click');
    assert.equal(output, trusted, `Unexpected click trust for "${fixtureButton}".`);
  });
}
