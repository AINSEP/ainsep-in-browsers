import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';
import { fixtureButton } from '../fixtures.mjs';

export const shortcuts = {
  id: 'saved-shortcuts',
  title: 'Discover a prompt saved in the sidebar and run a saved workflow',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, fixture, panel, waitFor, openFixture, note }) {
    await panel.click('#more');
    await panel.click('#settings-tab');
    await panel.click('#workflow-settings > summary');
    await panel.click('#new-shortcut');
    await panel.evaluate(`(() => {
      document.querySelector('#shortcut-name').value = 'Fixture prompt';
      document.querySelector('#shortcut-prompt').value = 'Read the fixture heading.';
      document.querySelector('#shortcut-editor').requestSubmit();
    })()`);
    const call = (action, input) => mcp.call('browser_shortcuts', { action, ...input });
    const prompt = await waitFor(
      async () => (await call('list')).shortcuts.find(({ name }) => name === 'Fixture prompt'),
      'the saved sidebar prompt',
    );
    await call('edit', { shortcutId: prompt.id, prompt: 'Read the result.' });
    await assertOutcome(
      mcp,
      { name: 'browser_shortcuts', args: { action: 'run', shortcutId: prompt.id } },
      ({ prompt: text }) => assert.equal(text, 'Read the result.'),
    );
    const { tabId, page } = await openFixture();
    const recipe = {
      url: fixture.url('/'),
      steps: [{ path: '/', action: 'click', role: 'button', label: fixtureButton }],
    };
    const { id } = await call('save', { name: 'Apply change', recipe });
    assert.deepEqual(await call('run', { shortcutId: id, tabId }), { steps: 1 });
    assert.notEqual(await page.evaluate("document.querySelector('#result').textContent"), 'Waiting');
    await call('delete', { shortcutId: id });
    await call('delete', { shortcutId: prompt.id });
    assert.deepEqual((await call('list')).shortcuts, []);
    note(
      'The sidebar and MCP used the same saved prompts. A saved workflow clicked the fixture through the normal page tool.',
    );
  },
};
