import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';
import { fixtureButton } from '../fixtures.mjs';

async function verifyWorkflowFocus({ panel, waitFor }, call, shortcutId) {
  await waitFor(
    () => panel.evaluate("Boolean(document.querySelector('#saved-shortcut-list .edit-workflow'))"),
    'the saved prompt card',
  );
  await panel.evaluate(`(() => {
    const control = document.querySelector('#saved-shortcut-list .edit-workflow');
    control.focus();
    control.dataset.focusProbe = '';
  })()`);
  await call('edit', { shortcutId, name: 'Updated fixture prompt', prompt: 'Read the result.' });
  await waitFor(
    () => panel.evaluate("document.querySelector('#saved-shortcut-list h3')?.textContent === 'Updated fixture prompt'"),
    'the updated prompt card',
  );
  assert.equal(
    await panel.evaluate(`document.activeElement.matches('#saved-shortcut-list .edit-workflow')
    && !document.activeElement.hasAttribute('data-focus-probe')`),
    true,
  );
}

async function verifyDeletedPromptFocus({ panel, waitFor }, call) {
  const next = await call('save', { name: 'Next fixture prompt', prompt: 'Read the next result.' });
  await waitFor(
    () => panel.evaluate("document.querySelector('#saved-shortcut-list').childElementCount === 2"),
    'both saved prompt cards',
  );
  await panel.evaluate(`(() => {
    const titles = [...document.querySelectorAll('#saved-shortcut-list h3')];
    const original = titles.find((title) => title.textContent === 'Updated fixture prompt');
    const remove = original.closest('article').querySelector('[data-focus-control="delete"]');
    remove.focus();
    remove.click();
  })()`);
  await waitFor(
    () => panel.evaluate("document.querySelector('#saved-shortcut-list').childElementCount === 1"),
    'the remaining prompt card',
  );
  assert.equal(await panel.evaluate('document.activeElement.id'), 'new-shortcut');
  await call('delete', { shortcutId: next.id });
}

export const shortcuts = {
  id: 'saved-shortcuts',
  title: 'Discover a prompt saved in the sidebar and run a saved workflow',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, fixture, panel, waitFor, openFixture, note }) {
    await panel.click('#more');
    await panel.click('#settings-tab');
    await panel.click('#settings-workflows');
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
    await verifyWorkflowFocus({ panel, waitFor }, call, prompt.id);
    await assertOutcome(
      mcp,
      { name: 'browser_shortcuts', args: { action: 'run', shortcutId: prompt.id } },
      ({ prompt: text }) => assert.equal(text, 'Read the result.'),
    );
    await verifyDeletedPromptFocus({ panel, waitFor }, call);
    const { tabId, page } = await openFixture();
    const recipe = {
      url: fixture.url('/'),
      steps: [{ path: '/', action: 'click', role: 'button', label: fixtureButton }],
    };
    const { id } = await call('save', { name: 'Apply change', recipe });
    assert.deepEqual(await call('run', { shortcutId: id, tabId }), { steps: 1 });
    assert.equal(await page.evaluate("document.querySelector('#result').textContent"), 'false');
    await call('delete', { shortcutId: id });
    assert.deepEqual((await call('list')).shortcuts, []);
    note(
      'The sidebar and MCP used the same saved prompts. A saved workflow clicked the fixture through the normal page tool.',
    );
  },
};
