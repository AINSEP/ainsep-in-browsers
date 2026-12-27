import assert from 'node:assert/strict';
import { assertOutcome, elementRef } from './helpers.mjs';

async function run(session) {
  const { tabId, page } = await session.openFixture('/shadow');
  const roots = await page.evaluate(`({
    open: document.querySelector('#open').shadowRoot?.mode,
    closed: document.querySelector('#closed').shadowRoot,
  })`);
  assert.deepEqual(roots, { open: 'open', closed: null }, 'The fixture did not create open and closed shadow roots.');

  await session.mcp.call('browser_tab', { tabId, action: 'focus' });
  await checkShadowMasks(session, { tabId, page });

  const { frames } = await session.mcp.call('browser_snapshot', { tabId, includeText: true });
  const frame = frames.find(({ frameId }) => frameId === 0);
  assert.ok(frame, 'The shadow fixture snapshot did not contain the main frame.');
  assert.equal(frame.omitted, false, 'The shadow fixture snapshot was truncated.');
  assert.equal(typeof frame.text, 'string', 'The shadow fixture snapshot did not return the requested text.');
  const closed = elementRef(frame, 'Closed root button');
  assert.ok(frame.text.includes('Closed root button'));
  await closedReads(session.mcp, { tabId, closed, frame });
  const opened = await session.mcp.call('browser_open', { url: session.fixture.url('/shadow'), read: 'text' });
  assert.match(opened.text, /Slotted receipt text/u);
  await session.mcp.call('browser_tab', { tabId, action: 'focus' });
  assert.ok(frame.text.includes('Open root button'), 'The snapshot omitted the open shadow caption.');

  const description = 'Open root button';
  const ref = elementRef(frame, description);
  const { downloadWatchId, ...clicked } = await session.mcp.call('browser_click', { tabId, ref });
  assert.ok(downloadWatchId);
  assert.deepEqual(
    clicked,
    {
      tabId,
      action: 'click',
      dispatched: true,
      observed: 'Page text, title, URL or control state changed.',
      changes: { shown: ['open clicked'], gone: ['Waiting'] },
      untrustedPageContent: true,
    },
    'The ref for the open shadow button did not produce a successful click receipt.',
  );
  assert.equal(
    await page.evaluate("document.querySelector('#shadow-result').textContent"),
    'open clicked',
    'The open shadow button did not receive the click.',
  );
  await verifyClosedClicks(session, { tabId, page, ref: closed });
}

async function checkShadowMasks(session, { tabId, page }) {
  for (const id of ['closed', 'light']) {
    // The whole host, so that the closed root's password and card fields are in the picture.
    const region = await page.evaluate(`(() => {
      const {left,top,width,height}=document.getElementById('${id}').getBoundingClientRect();
      return {x:Math.floor(left),y:Math.floor(top),width:Math.floor(width),height:Math.ceil(height)};
    })()`);
    const { regionsMasked } = await session.mcp.call('browser_screenshot', { tabId, region });
    assert.equal(regionsMasked > 0, id === 'closed', id);
  }
}

async function verifyClosedClicks({ mcp }, { tabId, page, ref }) {
  for (const modifiers of [undefined, ['shift']]) {
    await page.evaluate("void (document.querySelector('#shadow-result').textContent = 'Waiting')");
    const clicked = await mcp.call('browser_click', { tabId, ref, ...(modifiers && { modifiers }) });
    assert.equal(clicked.dispatched, true, JSON.stringify(clicked));
    assert.equal(await page.evaluate("document.querySelector('#shadow-result').textContent"), 'closed clicked');
  }
}

async function closedReads(mcp, { tabId, closed, frame }) {
  assert.equal(frame.text.split('Slotted receipt text').length, 2);
  const found = await mcp.call('browser_find', { tabId, selector: '#nested-go' });
  assert.equal(found.matches[0].label, 'Read nested report');
  const { element } = await mcp.call('browser_element', { tabId, ref: closed });
  assert.equal(element.label, 'Closed root button');
  const verify = await mcp.call('browser_verify', { tabId, ref: closed, condition: 'visible' });
  assert.equal(verify.conditionMet, true);
  const wait = await mcp.call('browser_wait', { tabId, query: 'Closed child frame receipt' });
  assert.equal(wait.conditionMet, true);
  const fields = [
    { name: 'data', kind: 'table' },
    { name: 'links', kind: 'links' },
  ];
  const data = await mcp.call('browser_extract', { tabId, fields });
  assert.deepEqual(data.fields.data, [['Report', 'Quarterly figures']]);
  assert.ok(data.fields.links.some(({ text }) => text === 'Closed link'));
  await assertOutcome(mcp, { name: 'browser_page_text', args: { tabId, format: 'markdown' } }, (result) => {
    assert.match(result.text, /## Closed heading/u);
    assert.match(result.text, /Closed child frame receipt/u);
    assert.doesNotMatch(result.text, /not-readable|4111111111111111/u);
  });
  const plain = await mcp.call('browser_page_text', { tabId });
  assert.match(plain.text, /Slotted receipt text/u);
  const tree = await mcp.call('browser_read_page', { tabId });
  assert.match(JSON.stringify(tree), /Read nested report/u);
  assert.doesNotMatch(JSON.stringify(tree), /not-readable|4111111111111111/u);
}

export const closedShadowRoot = {
  id: 'closed-shadow-root',
  title: 'Read composed closed shadow content, preserve masks and check a control by ref',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
