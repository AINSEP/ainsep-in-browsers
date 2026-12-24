import assert from 'node:assert/strict';
import { assertOutcome, assertToolError, elementRef, waitForPage } from './helpers.mjs';
import { toolContent } from '../mcp.mjs';

async function actOnControls({ mcp }, { page, tabId }) {
  await mcp.call('browser_type', { tabId, selector: '#note', text: 'Selector fixture' });
  assert.equal(await page.evaluate('document.querySelector("#note").value'), 'Selector fixture');
  await page.evaluate(`void document.querySelector('#apply').addEventListener('mouseover', () => {
    document.querySelector('#apply').dataset.hovered = 'yes';
  })`);
  await assertOutcome(mcp, { name: 'browser_hover', args: { tabId, selector: '#apply' } }, async () =>
    assert.equal(await page.evaluate('document.querySelector("#apply").dataset.hovered'), 'yes'),
  );
  await mcp.call('browser_click', { tabId, selector: '#apply' });
  assert.equal(await page.evaluate('document.querySelector("#result").textContent'), 'false');
}

async function observeControls({ mcp }, { tabId }) {
  const result = await mcp.call('browser_find', { tabId, selector: '#apply' });
  assert.equal(result.best.label, 'Apply fixture change');
  const ambiguous = await mcp.callRaw('browser_find', { tabId, selector: 'nav a' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.content[0].text, /matched 2 elements.*Next fixture page.*Fixture form/);
  assertToolError(
    await mcp.callRaw('browser_find', { tabId, selector: '#unknown' }),
    'CSS selector matched no elements in the permitted documents.',
  );
  const raw = await mcp.callRaw('browser_screenshot', { tabId, selector: '#apply' });
  const crop = toolContent('browser_screenshot', raw);
  assert.ok(crop.region.width > 0);
  assert.ok(crop.region.height > 0);
}

// Sharing the tab is enough to act in a frame from another site, by reference and by selector.
async function actInAnotherSite(session) {
  const { mcp, waitFor } = session;
  const url = session.fixture.url('/cross-site-form');
  const { tabId } = await mcp.call('browser_open', { url });
  const page = await session.findPage(url);
  await mcp.call('browser_wait', { tabId, query: 'Cross-site form' });
  const saved = (text) =>
    waitFor(
      async () => (await page.evaluate("document.querySelector('#saved').textContent")) === text,
      `the embedded form to save "${text}"`,
    );
  const embedded = await waitFor(async () => {
    const { frames } = await mcp.call('browser_snapshot', { tabId });
    return frames.find((frame) => frame.url.endsWith('/outside-form'));
  }, 'the embedded form in the snapshot');
  await mcp.call('browser_type', { tabId, ref: elementRef(embedded, 'Outside note'), text: 'By reference' });
  await mcp.call('browser_click', { tabId, ref: elementRef(embedded, 'Save outside note') });
  await saved('By reference');
  await mcp.call('browser_type', { tabId, selector: '#outside-note', text: 'By selector' });
  await mcp.call('browser_click', { tabId, selector: '#outside-save' });
  await saved('By selector');
}

async function run(session) {
  const tab = await session.openFixture();
  await actOnControls(session, tab);
  await observeControls(session, tab);

  const url = session.fixture.url('/selector-frames');
  const { tabId } = await session.mcp.call('browser_open', { url });
  const frames = { tabId, page: await session.findPage(url) };
  await waitForPage({ page: frames.page, waitFor: session.waitFor }, url);
  const local = await session.mcp.call('browser_find', { tabId: frames.tabId, query: 'Local frame action' });
  const result = await session.mcp.call('browser_find', {
    tabId: frames.tabId,
    frameId: local.best.frameId,
    selector: 'body > button',
  });
  assert.notEqual(result.best.frameId, 0);
  assert.equal(result.best.label, 'Local frame action');
  const until = 'visible';
  const wait = { tabId, frameId: local.best.frameId, selector: 'body > button', until };
  const { ref, label, ...rest } = await session.mcp.call('browser_wait', wait);
  assert.deepEqual(rest, { tabId, until, conditionMet: true });
  assert.ok(ref, 'the wait did not return a ref');
  assert.equal(label, 'Local frame action');
  assert.equal((await session.mcp.call('browser_element', { tabId, ref })).element.label, 'Local frame action');
  const sensitive = await session.mcp.callRaw('browser_type', {
    tabId: frames.tabId,
    selector: 'input[type=password]',
    text: 'fixture',
  });
  assertToolError(sensitive, 'Complete this sensitive action manually.');
  await actInAnotherSite(session);
}

export const selectors = {
  id: 'selectors',
  title: 'Resolve CSS matches and reuse masked captures and guarded actions',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
