import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';
import { toolContent } from '../mcp.mjs';

const bounds = { x: 64, y: 48, width: 64, height: 32 };

async function saveCaptures(mcp, { tabId, page }) {
  const args = { tabId, format: 'png', scale: 'css', output: 'artifact', changes: true };
  const first = await mcp.call('browser_screenshot', args);
  assert.deepEqual(first.changes, { compared: false, reason: 'baseline_missing' });
  await page.evaluate("void (document.querySelector('#secret').value = 'new-value')");
  const hidden = await mcp.call('browser_screenshot', args);
  assert.deepEqual(hidden.changes, { compared: true, changed: false, regions: [], coordinateSpace: 'viewport-css' });
  await page.evaluate("void (document.querySelector('#box').style.background = '#902040')");
  const second = await assertOutcome(mcp, { name: 'browser_screenshot', args, raw: true }, (raw) => {
    const result = toolContent('browser_screenshot', raw);
    assert.equal(result.changes.changed, true);
    assert.deepEqual(result.changes.regions, [bounds]);
  });
  return { baselineId: first.fileId, actual: toolContent('browser_screenshot', second) };
}

export const visualDiff = {
  id: 'visual-diff',
  title: 'Outline only the visible change and compare two retained masked screenshots',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, openFixture, waitFor }) {
    const tab = await openFixture('/visual-diff');
    await mcp.call('browser_tab', { tabId: tab.tabId, action: 'focus' });
    const { baselineId, actual } = await saveCaptures(mcp, tab);
    const compare = { action: 'compare', baselineId, actualId: actual.fileId, threshold: 0, saveAs: 'visual-diff.png' };
    await assertOutcome(mcp, { name: 'browser_artifact', args: compare, raw: true }, (raw) => {
      const result = toolContent('browser_artifact', raw);
      assert.equal(result.comparable, true);
      assert.equal(result.differentPixels, bounds.width * bounds.height);
      assert.deepEqual(result.bounds, bounds);
      assert.equal(result.file.filename, 'visual-diff.png');
      assert.equal(result.file.complete, true);
      assert.equal(result.diffFileId, result.file.fileId);
      assert.equal(raw.content.find(({ type }) => type === 'image').mimeType, 'image/png');
    });
    const point = { x: 80, y: 60 };
    await mcp.call('browser_pointer', { tabId: tab.tabId, screenshotId: actual.screenshotId, gesture: 'click', point });
    await waitFor(() => tab.page.evaluate('diffClicked'), 'a click using the outlined screenshot');
  },
};
