import assert from 'node:assert/strict';
import { assertToolError, elementRef, mainFrame } from './helpers.mjs';

async function run(session) {
  const { mcp, waitFor } = session;
  const { tabId, page } = await session.openFixture('/partly-covered');
  const act = async (name, label, args) => {
    const ref = elementRef(await mainFrame(session, tabId), label);
    return mcp.callRaw(name, { tabId, ref, ...args });
  };
  const click = async (label, id) => {
    await page.evaluate('window.clicked = []; undefined');
    const result = await act('browser_click', label);
    assert.notEqual(result.isError, true, `${label}: ${result.content?.[0]?.text}`);
    const received = () => page.evaluate('window.clicked.join()');
    await waitFor(async () => (await received()) !== '', `a click on "${label}"`);
    assert.equal(await received(), id, `"${label}" did not receive the click.`);
  };

  await click('Partly covered', 'wide');
  await click('Wrapped link', 'wrapped');
  await click('Chart link', 'chart');
  assert.equal(await page.evaluate('location.hash'), '#chart', 'The SVG link did not navigate.');

  const checked = await act('browser_check', 'Styled choice', { checked: true });
  assert.notEqual(checked.isError, true, checked.content?.[0]?.text);
  assert.equal(await page.evaluate("document.querySelector('#choice').checked"), true, 'The checkbox did not change.');

  // Keep the middle of the window covered so that only scrolling to an edge exposes the button.
  await page.evaluate("document.querySelector('#band').hidden = false; undefined");
  await click('Partly covered', 'wide');

  await page.evaluate('window.clicked = []; undefined');
  assertToolError(await act('browser_click', 'Fully covered'), 'The element is covered or out of view.');
  assert.equal(await page.evaluate('window.clicked.length'), 0, 'A covered button received a click.');
}

export const partlyCoveredControls = {
  id: 'partly-covered-controls',
  title: 'Operate partly covered, wrapped, label-covered and SVG controls without clicking through a cover',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
