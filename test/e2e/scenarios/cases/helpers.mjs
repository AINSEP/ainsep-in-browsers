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

export async function assertUntouched(page) {
  assert.equal(
    await page.evaluate("document.querySelector('#result').textContent"),
    initialOutput,
    'The fixture changed without an approved action.',
  );
}

export function buttonRef(mcp, tabId) {
  return fixtureRef(mcp, tabId, fixtureButton);
}

export function assertToolError(result, message) {
  assert.equal(result.isError, true, `Expected an MCP tool error: ${message}`);
  assert.equal(result.content?.[0]?.text, message, 'Unexpected MCP tool error.');
}

// The product is moving from per-action approval to autonomous actions. Until that lands,
// answer a review if the panel shows one; afterwards the call simply returns.
export async function actCall({ mcp, panel }, name, options) {
  const { args, description, preview } = options;
  const response = mcp.callRaw(name, args);
  const review = new AbortController();
  const settled = response.finally(() => review.abort());
  const reviewed = await Promise.race([
    panel.waitForReview(description, preview, review.signal).then((state) => state === true),
    settled.then(() => false),
  ]);
  if (reviewed) await panel.allowOnce();
  return response;
}

export async function waitForPage(session, path) {
  const url = session.fixture.url(path);
  await session.waitFor(
    () => session.page.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`),
    `the fixture to finish loading ${path}`,
  );
  assert.equal(await session.page.evaluate('location.href'), url, 'The fixture reached the wrong history entry.');
}
