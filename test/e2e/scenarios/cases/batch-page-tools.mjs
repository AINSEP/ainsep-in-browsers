import assert from 'node:assert/strict';
import { assertOutcome, elementRef } from './helpers.mjs';
import { toolContent } from '../mcp.mjs';

async function verifyImages(mcp, entries) {
  const stored = entries.filter(({ name }) => name === 'browser_screenshot').map(({ result }) => result);
  assert.equal(stored.length, 2);
  assert.notEqual(stored[0].artifactId, stored[1].artifactId);
  for (const screenshot of stored) {
    assert.ok(screenshot.screenshotId);
    assert.ok(screenshot.width > 0 && screenshot.height > 0);
    const result = await mcp.callRaw('browser_artifact', { action: 'read', fileId: screenshot.artifactId });
    assert.notEqual(result.isError, true, result.content[0]?.text);
    assert.ok(result.content.some(({ type, mimeType }) => type === 'image' && mimeType === 'image/png'));
  }
}

export const batchPageTools = {
  id: 'batch-page-tools',
  title: 'Use forms, mouse, text, tree and two retrievable screenshots in a single batch',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, openFixture }) {
    const { tabId, page } = await openFixture('/batch-page-tools');
    await mcp.call('browser_tab', { tabId, action: 'focus' });
    const {
      frames: [frame],
    } = await mcp.call('browser_snapshot', { tabId });
    const point = await page.evaluate(`(() => {
      const { x, y, width, height } = document.getElementById('publish').getBoundingClientRect();
      return { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) };
    })()`);
    const step = (name, options = {}) => ({ name, arguments: { tabId, ...options } });
    const shot = () => step('browser_screenshot', { format: 'png', scale: 'css' });
    const steps = [
      step('browser_fill_form', { fields: [{ ref: elementRef(frame, 'Account'), kind: 'text', text: 'Jane' }] }),
      step('browser_form_fill', { fields: [{ label: 'Updates', value: true }] }),
      shot(),
      step('browser_mouse', { action: 'click', point }),
      step('browser_page_text'),
      step('browser_read_page'),
      shot(),
    ];
    const name = 'browser_batch';
    await assertOutcome(mcp, { name, args: { steps }, raw: true }, async (raw) => {
      const reply = toolContent(name, raw);
      assert.equal(reply.complete, true, JSON.stringify(reply));
      assert.equal(reply.entries.length, steps.length);
      assert.ok(raw.content.some(({ type }) => type === 'image'));
      assert.match(reply.entries[4].result.text, /Batch report published/u);
      assert.equal(await page.evaluate("document.querySelector('#account').value"), 'Jane');
      assert.equal(await page.evaluate("document.querySelector('#updates').checked"), true);
      await verifyImages(mcp, reply.entries);
    });
  },
};
