import assert from 'node:assert/strict';
import { assertOutcome, assertToolError, fixtureRef, waitForPage } from './helpers.mjs';

const log = (page) => page.evaluate('JSON.stringify(globalThis.presses)').then(JSON.parse);

async function holdControl({ browser, mcp }, { tabId, page }) {
  const ref = await fixtureRef(mcp, tabId, 'Hold to confirm');
  // Firefox can run background-page timers only once a second. Leave time for the confirmation timer to fire.
  const holdMs = 2500;
  await assertOutcome(mcp, { name: 'browser_click', args: { tabId, ref, holdMs } }, async (receipt) => {
    assert.equal(receipt.dispatched, true);
    const [press] = await log(page);
    // The page and the extension keep separate clocks, so allow a small difference.
    assert.ok(press.heldFor >= holdMs - 50, `The button was down for ${press.heldFor} ms.`);
    assert.equal(press.trusted, browser === 'chrome', 'Chrome sends real input and Firefox sends synthetic events.');
    assert.equal(await page.evaluate("document.querySelector('#state').textContent"), 'Confirmed');
  });
}

async function holdPoint({ mcp }, { tabId, page }) {
  const point = await page.evaluate(`(() => {
    const { x, y, width, height } = document.querySelector('#confirm').getBoundingClientRect();
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  })()`);
  await assertOutcome(
    mcp,
    { name: 'browser_mouse', args: { tabId, action: 'click', point, holdMs: 700 } },
    async (receipt) => {
      assert.equal(receipt.dispatched, true);
      const { heldFor } = (await log(page)).at(-1);
      assert.ok(heldFor >= 650, `The button was down for ${heldFor} ms.`);
    },
  );
}

async function holdUntilThePageLeaves({ fixture, mcp, waitFor }, { tabId, page }) {
  const ref = await fixtureRef(mcp, tabId, 'Hold to open');
  const receipt = await mcp.call('browser_click', { tabId, ref, holdMs: 20_000 });
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.navigated, true, JSON.stringify(receipt));
  assert.equal(receipt.url, fixture.url('/next'));
  await waitForPage({ page, waitFor }, fixture.url('/next'));
}

export const pressAndHold = {
  id: 'press-and-hold',
  title: 'Hold a control by reference and by coordinates, and end the hold when the page leaves',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const tab = await session.openFixture('/hold');
    await holdControl(session, tab);
    await holdPoint(session, tab);
    await holdUntilThePageLeaves(session, tab);
  },
};

export const holdReleasedOnTimeout = {
  id: 'hold-released-on-timeout',
  title: 'Release a held button when its call times out',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  shortCompanionDeadline: true,
  async run({ mcp, openFixture, waitFor }) {
    const { tabId, page } = await openFixture('/hold');
    // In Chrome the console log keeps the debugger attached, so the hold itself has to release the button.
    await mcp.call('browser_console', { tabId });
    assertToolError(
      await mcp.callRaw('browser_click', { tabId, selector: '#steady', holdMs: 60_000 }),
      'The browser call timed out. Inspect the page before retrying an action.',
    );
    const presses = await waitFor(async () => {
      const seen = await log(page);
      return seen.length > 0 && seen;
    }, 'the button to be released after the timeout');
    assert.equal(presses.length, 1);
    assert.ok(presses[0].heldFor < 10_000, `The button was down for ${presses[0].heldFor} ms.`);
  },
};
