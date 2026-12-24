import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';
import { assertOutcome, assertToolError, clickFixture, fixtureRef, waitForPage } from './helpers.mjs';

async function typeAndScroll({ mcp }, { tabId, page }) {
  const ref = await fixtureRef(mcp, tabId, 'Fixture note');
  const text = 'Agent fixture note';
  await assertOutcome(mcp, { name: 'browser_type', args: { tabId, ref, text } }, async (typed) => {
    assert.equal(typed.dispatched, true, 'The type was not dispatched.');
    assert.equal(
      await page.evaluate("document.querySelector('#note').value"),
      text,
      'Typing did not update the input.',
    );
  });

  const before = await page.evaluate('scrollY');
  // Move far enough to distinguish a viewport scroll from layout rounding.
  const args = { tabId, direction: 'down', pixels: 320 };
  await assertOutcome(mcp, { name: 'browser_scroll', args }, async (scrolled) => {
    assert.equal(scrolled.dispatched, true, 'The scroll was not dispatched.');
    const after = await page.evaluate('scrollY');
    assert.ok(after > before, `The viewport did not scroll down (before ${before}, after ${after}).`);
    assert.equal(scrolled.deltaY, after - before, 'The scroll receipt does not match the viewport scroll.');
  });
}

async function navigate(session, { tabId, page }, path) {
  const url = session.fixture.url(path);
  await assertOutcome(session.mcp, { name: 'browser_navigate', args: { tabId, url } }, async (receipt) => {
    assert.equal(receipt.dispatched, true, `The navigation to ${path} was not dispatched.`);
    await waitForPage({ page, waitFor: session.waitFor }, url);
  });
}

async function verifyHistory(session, tab) {
  // Chrome can skip history entries that never received a user gesture.
  await clickFixture(session, tab);
  await navigate(session, tab, '/next');
  await assertOutcome(
    session.mcp,
    { name: 'browser_history', args: { tabId: tab.tabId, direction: 'back' } },
    async (history) => {
      assert.equal(history.dispatched, true, 'The browser did not accept the history action.');
      await waitForPage({ page: tab.page, waitFor: session.waitFor }, session.fixture.url('/'));
    },
  );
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

async function verifyMasking(session, tab) {
  await navigate(session, tab, '/form');
  const { page, tabId } = tab;
  const { mcp } = session;
  await populateForm(page);
  const snapshot = await assertOutcome(
    mcp,
    { name: 'browser_snapshot', raw: true, args: { tabId, includeText: true } },
    (result) => {
      const { frames } = toolContent('browser_snapshot', result);
      const count = frames[0].elements.filter(({ label, manual }) => label === 'Sensitive field' && manual).length;
      assert.equal(count, Object.keys(sensitive).length, 'The snapshot did not mark both sensitive fields.');
      const required = frames[0].elements.filter((element) => element.required).map(({ label }) => label);
      assert.deepEqual(required, ['Name', 'Email'], 'The snapshot did not mark exactly the required fields.');
      assertMasked(result, 'browser_snapshot');
    },
  );
  const { tree } = await mcp.call('browser_read_page', { tabId, filter: 'interactive' });
  const required = tree.filter(({ state }) => state?.required).map(({ name }) => name);
  assert.deepEqual(required, ['Name', 'Email'], 'The page tree did not mark exactly the required fields.');
  const fields = [{ name: 'visible', kind: 'text' }];
  await assertOutcome(mcp, { name: 'browser_extract', raw: true, args: { tabId, fields } }, (result) => {
    toolContent('browser_extract', result);
    assertMasked(result, 'browser_extract');
  });
  const { frames } = toolContent('browser_snapshot', snapshot);
  const manual = frames[0].elements.find(({ label, manual }) => label === 'Sensitive field' && manual);
  await verifySensitiveGuard(mcp, tab, manual.ref);
}

async function verifySensitiveGuard(mcp, { tabId, page }, ref) {
  const blocked = await mcp.callRaw('browser_type', { tabId, ref, text: 'Agent override' });
  assertToolError(blocked, 'Complete this sensitive action manually.');
  assert.equal(await page.evaluate("document.querySelector('#password').value"), sensitive.password);
}

async function run(session) {
  const tab = await session.openFixture();
  await typeAndScroll(session, tab);
  await verifyHistory(session, tab);
  await verifyMasking(session, tab);
}

export const pageActions = {
  id: 'page-actions',
  title: 'Type, scroll, navigate, and read a masked form',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
