import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

export const hiddenTabKeyboard = {
  id: 'hidden-tab-keyboard',
  title: 'Type into a field focused by a click in a background Chrome tab',
  browsers: ['chrome'],
  dpr: [1],
  async run({ mcp, openFixture, waitFor }) {
    const { tabId, page } = await openFixture('/tool-input');
    const hidden = () => page.evaluate("document.visibilityState === 'hidden'");
    await waitFor(hidden, 'the fixture tab to be hidden');
    // The console lease keeps the debugger attached after the keyboard call.
    await mcp.call('browser_console', { tabId });
    await mcp.call('browser_click', { tabId, selector: '#autocomplete' });
    assert.equal(
      await page.evaluate("document.hidden && !document.hasFocus() && document.activeElement.id === 'autocomplete'"),
      true,
      'the click focused the field while the tab stayed in the background',
    );
    const text = 'xyz';
    await assertOutcome(
      mcp,
      { name: 'browser_keyboard', args: { tabId, text, pacing: 0 } },
      async ({ dispatched, typedCharacters }) => {
        assert.equal(dispatched, true);
        assert.equal(typedCharacters, text.length);
        assert.equal(
          await page.evaluate("document.querySelector('#autokeys').value"),
          text,
          'the field saw each keydown',
        );
        assert.equal(await page.evaluate("document.querySelector('#autocomplete').value"), text);
      },
    );
    await waitFor(hidden, 'the tab to be hidden again after typing');
  },
};
