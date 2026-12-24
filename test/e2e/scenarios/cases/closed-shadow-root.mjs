import assert from 'node:assert/strict';
import { elementRef } from './helpers.mjs';

async function run(session) {
  const { tabId, page } = await session.openFixture('/shadow');
  const roots = await page.evaluate(`({
    open: document.querySelector('#open').shadowRoot?.mode,
    closed: document.querySelector('#closed').shadowRoot,
  })`);
  assert.deepEqual(roots, { open: 'open', closed: null }, 'The fixture did not create open and closed shadow roots.');

  await session.mcp.call('browser_tab', { tabId, action: 'focus' });
  for (const id of ['closed', 'light']) {
    const region = await page.evaluate(`(() => {
      const {left,top}=document.getElementById('${id}').getBoundingClientRect();
      return {x:Math.floor(left),y:Math.floor(top),width:120,height:40};
    })()`);
    const { regionsMasked } = await session.mcp.call('browser_screenshot', { tabId, region });
    assert.equal(regionsMasked > 0, id === 'closed', id);
  }

  const { frames } = await session.mcp.call('browser_snapshot', { tabId, includeText: true });
  const frame = frames.find(({ frameId }) => frameId === 0);
  assert.ok(frame, 'The shadow fixture snapshot did not contain the main frame.');
  assert.equal(frame.omitted, false, 'The shadow fixture snapshot was truncated.');
  assert.equal(typeof frame.text, 'string', 'The shadow fixture snapshot did not return the requested text.');
  assert.ok(!frame.elements.some(({ label }) => label === 'Closed root button'), 'A closed shadow control got a ref.');
  assert.ok(!frame.text.includes('Closed root button'), 'The snapshot exposed a closed shadow caption.');
  assert.ok(frame.text.includes('Open root button'), 'The snapshot omitted the open shadow caption.');

  const description = 'Open root button';
  const ref = elementRef(frame, description);
  const clicked = await session.mcp.call('browser_click', { tabId, ref });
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
}

export const closedShadowRoot = {
  id: 'closed-shadow-root',
  title: 'Keep closed shadow controls private and click an open shadow control by ref',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
