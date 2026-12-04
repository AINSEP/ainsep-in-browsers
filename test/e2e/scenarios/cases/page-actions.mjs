import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';
import { assertToolError, assertUntouched, buttonRef, fixtureRef, actCall, waitForPage } from './helpers.mjs';

async function act(session, name, options) {
  return toolContent(name, await actCall(session, name, options));
}

async function typeAndScroll(session, tabId) {
  const { mcp, page } = session;
  const ref = await fixtureRef(mcp, tabId, 'Fixture note');
  const text = 'Approved fixture note';
  const typed = await act(session, 'browser_type', { args: { tabId, ref, text }, description: 'Fixture note' });
  assert.equal(typed.dispatched, true, 'The type was not dispatched.');
  assert.equal(await page.evaluate("document.querySelector('#note').value"), text, 'Typing did not update the input.');

  const before = await page.evaluate('scrollY');
  // Move far enough to distinguish a viewport scroll from layout rounding.
  const args = { tabId, direction: 'down', pixels: 320 };
  const scrolled = await act(session, 'browser_scroll', { args, description: 'Scroll' });
  assert.equal(scrolled.dispatched, true, 'The scroll was not dispatched.');
  const after = await page.evaluate('scrollY');
  assert.ok(after > before, `The viewport did not scroll down (before ${before}, after ${after}).`);
  assert.equal(scrolled.deltaY, after - before, 'The scroll receipt does not match the viewport scroll.');
}

async function navigate(session, tabId, path) {
  const url = session.fixture.url(path);
  const receipt = await act(session, 'browser_navigate', { args: { tabId, url }, description: `Open ${url}` });
  assert.equal(receipt.dispatched, true, `The navigation to ${path} was not dispatched.`);
  await waitForPage(session, path);
}

async function verifyHistory(session, tabId) {
  const ref = await buttonRef(session.mcp, tabId);
  await navigate(session, tabId, '/next');
  const args = { tabId, direction: 'back' };
  const history = await act(session, 'browser_history', { args, description: 'Go back to' });
  assert.equal(history.dispatched, 'queued', 'The history action did not queue navigation.');
  await waitForPage(session, '/');
  const stale = await session.mcp.callRaw('browser_click', { tabId, ref });
  assertToolError(stale, 'Stale or unknown element reference. Take a fresh snapshot.');
  await assertUntouched(session.page);
}

const ordinary = { name: 'Fixture Contact', email: 'contact@example.test' };
const sensitive = { password: 'fixture-password-marker', card: '4242000012349876' };

async function populateForm(page) {
  const values = { ...ordinary, ...sensitive };
  await page.evaluate(`(() => {
    for (const [id, value] of Object.entries(${JSON.stringify(values)})) document.getElementById(id).value = value;
  })()`);
  await page.click('#submit');
  const populated = await page.evaluate(`Object.fromEntries(${JSON.stringify(Object.keys(values))}
    .map(id => [id, document.getElementById(id).value]))`);
  assert.deepEqual(populated, values, 'The fixture setup did not fill every field.');
  const expected = Object.values(ordinary).join(' · ');
  assert.equal(await page.evaluate("document.querySelector('#contact').textContent"), expected);
}

function assertMasked(result, tool) {
  const serialized = JSON.stringify(result);
  for (const [field, value] of Object.entries(sensitive)) {
    assert.ok(!serialized.includes(value), `${tool} leaked the ${field} value.`);
  }
  for (const field of Object.keys(ordinary)) {
    assert.ok(serialized.includes(ordinary[field]), `${tool} omitted the displayed ${field} value.`);
  }
}

async function verifyMasking(session, tabId) {
  await navigate(session, tabId, '/form');
  const { page, mcp } = session;
  await populateForm(page);
  const snapshot = await mcp.callRaw('browser_snapshot', { tabId, includeText: true });
  const { frames } = toolContent('browser_snapshot', snapshot);
  const manual = frames[0].elements.filter(({ label, manual }) => label === 'Sensitive field' && manual);
  assert.equal(manual.length, Object.keys(sensitive).length, 'The snapshot did not mark both sensitive fields.');
  assertMasked(snapshot, 'browser_snapshot');
  const fields = [{ name: 'visible', kind: 'text' }];
  const extract = await mcp.callRaw('browser_extract', { tabId, fields });
  toolContent('browser_extract', extract);
  assertMasked(extract, 'browser_extract');
}

async function run(session) {
  const { tabId } = await session.openFixture();
  await typeAndScroll(session, tabId);
  await verifyHistory(session, tabId);
  await verifyMasking(session, tabId);
}

export const pageActions = {
  id: 'page-actions',
  title: 'Type, scroll, navigate, and read a masked form',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
