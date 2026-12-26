import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

export const dismissOverlays = {
  id: 'dismiss-overlays',
  title: 'Decline optional cookies through preferences, then close an overlay and a localized frame banner',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, openFixture, fixture }) {
    const { tabId, page } = await openFixture('/dismiss');
    await stylePreferences(page);
    const name = 'browser_dismiss';
    await assertOutcome(mcp, { name, args: { tabId } }, async (receipt) => {
      assert.equal(receipt.dismissed, true, JSON.stringify(receipt));
      assert.equal(receipt.verified, false);
      assert.deepEqual(receipt.leftOn, ['Personalization']);
      assert.equal(receipt.choice, 'decline');
      assert.deepEqual(
        receipt.steps.map(({ label }) => label),
        ['Manage preferences', 'Analytics', 'Social media', 'Save preferences'],
      );
      assert.equal(await page.evaluate('consent'), 'essential');
    });
    const overlay = await mcp.call(name, { tabId, kind: 'overlay' });
    assert.equal(overlay.verified, true, JSON.stringify(overlay));
    assert.equal(await page.evaluate("document.querySelector('#newsletter')"), null);
    await stallEarlierFrame(page, fixture.otherUrl('/dismiss-stalled'));
    const child = await mcp.call(name, { tabId });
    // The sibling's receipt shows that the scan has moved past the stalled frame.
    await page.evaluate("document.querySelector('iframe').remove()");
    assert.equal(child.verified, true, JSON.stringify(child));
    assert.equal(child.steps[0].label, 'Tout refuser');
  },
};

async function stallEarlierFrame(page, url) {
  await page.evaluate(`(async () => {
    const ad = document.querySelector('iframe');
    const loaded = frame => new Promise(resolve => frame.addEventListener('load', resolve, { once: true }));
    const pendingAd = loaded(ad);
    ad.src = ${JSON.stringify(url)};
    await pendingAd;
    const consent = document.createElement('iframe');
    const pendingConsent = loaded(consent);
    consent.src = '/dismiss-child';
    ad.after(consent);
    await pendingConsent;
    return new Promise(resolve => {
      addEventListener('message', function started(event) {
        if (event.source !== ad.contentWindow || event.data !== 'stalling') return;
        removeEventListener('message', started);
        resolve(true);
      });
      ad.contentWindow.postMessage('stall', '*');
    });
  })()`);
}

async function stylePreferences(page) {
  await page.evaluate(`(() => {
    document.getElementById('manage').addEventListener('click', () => {
      const preferences = document.getElementById('preferences');
      const analytics = preferences.querySelector('input');
      analytics.style.cssText = 'position:absolute; width:0; height:0; margin:0; padding:0; border:0';
      const locked = document.createElement('label');
      locked.textContent = 'Personalization';
      const option = document.createElement('input');
      option.type = 'checkbox';
      option.checked = true;
      option.disabled = true;
      locked.append(option);
      preferences.append(locked);
    });
  })()`);
}
