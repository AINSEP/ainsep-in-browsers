import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

export const dismissOverlays = {
  id: 'dismiss-overlays',
  title: 'Decline optional cookies through preferences, then close an overlay and a localized frame banner',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, openFixture }) {
    const { tabId, page } = await openFixture('/dismiss');
    const name = 'browser_dismiss';
    await assertOutcome(mcp, { name, args: { tabId } }, async (receipt) => {
      assert.equal(receipt.verified, true, JSON.stringify(receipt));
      assert.equal(receipt.choice, 'decline');
      assert.deepEqual(
        receipt.steps.map(({ label }) => label),
        ['Manage preferences', 'Analytics', 'Save preferences'],
      );
      assert.equal(await page.evaluate('consent'), 'essential');
    });
    const overlay = await mcp.call(name, { tabId, kind: 'overlay' });
    assert.equal(overlay.verified, true, JSON.stringify(overlay));
    assert.equal(await page.evaluate("document.querySelector('#newsletter')"), null);
    const snapshot = await mcp.call('browser_snapshot', { tabId });
    const frame = snapshot.frames.find(({ frameId }) => frameId !== 0);
    assert.ok(frame);
    const child = await mcp.call(name, { tabId, frameId: frame.frameId, kind: 'cookies' });
    assert.equal(child.verified, true, JSON.stringify(child));
    assert.equal(child.steps[0].label, 'Tout refuser');
  },
};
