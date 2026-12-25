import assert from 'node:assert/strict';
import { assertOutcome, waitForPage } from './helpers.mjs';

export const typeEnter = {
  id: 'type-enter',
  title: 'Type and press Enter once in a search form, textarea and replaced field',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ fixture, mcp, openFixture, waitFor }) {
    const { tabId, page } = await openFixture('/type-enter');
    const name = 'browser_type';
    const type = (selector, text) => ({ tabId, selector, text, enter: true });
    const replaced = await mcp.call(name, type('#replace', 'written once'));
    assert.deepEqual([replaced.typed, replaced.enter.dispatched], [true, false]);
    assert.match(replaced.enter.error, /replaced|no longer visible/u);

    await assertOutcome(mcp, { name, args: type('#notes', 'note') }, async (receipt) => {
      assert.deepEqual([receipt.typed, receipt.enter.dispatched], [true, true]);
      assert.equal(await page.evaluate("document.querySelector('#notes').value"), 'note\n');
    });
    await assertOutcome(mcp, { name, args: type('input[type=search]', 'orchids') }, async (receipt) => {
      assert.deepEqual([receipt.typed, receipt.enter.dispatched], [true, true]);
      await waitForPage({ page, waitFor }, fixture.url('/type-enter-results?q=orchids'));
      const observed = await page.evaluate(
        "JSON.stringify([sessionStorage.getItem('submissions'), sessionStorage.getItem('typed-search')])",
      );
      assert.deepEqual(JSON.parse(observed), ['1', 'orchids']);
    });
  },
};
