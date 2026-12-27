import assert from 'node:assert/strict';
import { assertOutcome, waitForPage } from './helpers.mjs';

async function readStyle(mcp, tabId, { selector, property }) {
  const { best, matches } = await mcp.call('browser_find', { tabId, selector });
  const { ref } = best ?? matches[0];
  const result = await mcp.call('browser_element', { tabId, ref, styles: [property] });
  return result.styles[property];
}

async function verifiedHighlight(mcp, { tabId, page }) {
  const { best, matches } = await mcp.call('browser_find', { tabId, selector: '#move' });
  const { ref } = best ?? matches[0];
  const screenshot = () => mcp.callRaw('browser_screenshot', { tabId });
  const content = (result) => result.content.find(({ type }) => type === 'image').data;
  const before = content(await screenshot());
  await assertOutcome(
    mcp,
    {
      name: 'browser_element',
      args: { tabId, ref, styles: ['color', '--theme'], highlight: 'show', color: 'magenta' },
    },
    (result) => {
      assert.equal(result.highlighted, true);
      assert.deepEqual(result.styles, { color: 'rgb(12, 34, 56)', '--theme': 'cobalt' });
    },
  );
  assert.equal(content(await screenshot()), before, 'The outline must not appear in a capture.');
  const pseudo = await mcp.call('browser_element', { tabId, ref, styles: ['font-size'], pseudo: '::before' });
  assert.equal(pseudo.styles['font-size'], '16px');
  await page.evaluate("void (document.querySelector('#move').style.marginLeft = '30px')");
  await mcp.call('browser_click', { tabId, ref });
  assert.equal(await page.evaluate("document.querySelector('#out').textContent"), 'Clicked');
}

export const elementStyleHighlight = {
  id: 'element-style-highlight',
  title: 'Read styles across roots and frames and capture without the element highlight',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ fixture, mcp, openFixture, waitFor }) {
    const tab = await openFixture('/element-style');
    await mcp.call('browser_tab', { tabId: tab.tabId, action: 'focus' });
    assert.equal(await readStyle(mcp, tab.tabId, { selector: '#shadow-style', property: 'color' }), 'rgb(80, 24, 90)');
    assert.equal(await readStyle(mcp, tab.tabId, { selector: '#frame-style', property: 'font-size' }), '19px');
    await verifiedHighlight(mcp, tab);
    const url = fixture.url('/next');
    await mcp.call('browser_navigate', { tabId: tab.tabId, url });
    await waitForPage({ page: tab.page, waitFor }, url);
  },
};
