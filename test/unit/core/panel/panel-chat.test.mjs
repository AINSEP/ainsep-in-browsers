// jsdom supplies the chat and model forms from the Firefox panel markup, with scripts inactive.
// The tests drive form events and focus directly, which requires no layout API stubs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { panel as firefoxPanel } from '../../../fixtures/firefox-panel.mjs';
import { deferred, settle } from '../../../fixtures/panel-dom.mjs';
import { providerDefaults } from '../../../../src/core/providers.js';

const panel = (t, overrides) => firefoxPanel(t, { ...overrides, chatEnabled: true });
const model = { provider: 'openai', endpoint: providerDefaults.openai, model: 'fixture-model', key: '' };

function enterModel(ui, options = {}) {
  for (const [field, value] of Object.entries({ ...model, ...options })) ui.node(field).value = value;
  ui.event('model', 'input');
  return ui.event('model-form', 'submit');
}

test('shows provider defaults and handles missing, invalid, denied, and saved model settings', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  assert.equal(
    ui.node('endpoint').value,
    providerDefaults.openai,
    'The compatible provider starts with its default URL',
  );
  assert.equal(ui.node('endpoint').required, true, 'Compatible providers require an endpoint');
  ui.node('prompt').value = 'Hello';
  assert.equal(ui.key('prompt', 'Enter'), false, 'Plain Enter submits the prompt');
  assert.equal(ui.node('notice').hidden, true, 'No prompt to configure a provider');
  assert.deepEqual(ui.commands(), [], 'Missing settings do not start a task');
  ui.click('chat-tab');
  ui.click('model-picker');
  ui.click('manage-model');
  assert.equal(ui.document.activeElement, ui.node('credentials-heading'));
  ui.node('provider').value = 'gemini';
  ui.event('provider', 'change');
  assert.equal(ui.node('endpoint-label').hidden, true, 'Gemini supplies its endpoint');
  assert.equal(ui.node('endpoint').required, false, 'The hidden endpoint is no longer required');

  assert.equal(enterModel(ui, { model: ' ' }), false, 'The panel handles model form submission');
  assert.equal(ui.text('notice-message'), 'Enter a model ID.', 'Invalid models are rejected before permissions');
  ui.ports.permissions.request.mock.mockImplementation(async () => false);
  enterModel(ui);
  await settle();
  assert.equal(
    ui.text('notice-message'),
    'The browser did not grant access to the model endpoint.',
    'Permission denial is surfaced',
  );
  assert.equal(ui.ports.storage.session.set.mock.callCount(), 0, 'Denied settings are never stored');

  ui.ports.permissions.request.mock.mockImplementation(async () => true);
  enterModel(ui, { provider: 'gemini', endpoint: '', model: '  local-model  ', key: '  sample  ', effort: 'high' });
  await settle();
  assert.deepEqual(
    ui.ports.permissions.request.mock.calls.at(-1).arguments,
    [{ origins: ['https://generativelanguage.googleapis.com/*'] }],
    'The permission scope comes from the provider default',
  );
  assert.deepEqual(
    ui.ports.storage.session.set.mock.calls.at(-1).arguments,
    [{ ainsepModel: { provider: 'gemini', endpoint: '', model: 'local-model', key: 'sample', effort: 'high' } }],
    'Saved model settings are trimmed and stored in the session',
  );
  assert.equal(ui.node('pane-chat').hidden, false, 'Saving returns to chat');
  assert.equal(ui.document.activeElement, ui.node('prompt'), 'Saving focuses the chat prompt');
  assert.equal(ui.text('model-label'), 'Google Gemini · local-model · High', 'The saved model name appears in chat');
  ui.node('prompt').value = '   ';
  ui.event('prompt-form', 'submit');
  assert.equal(ui.node('messages').childElementCount, 0, 'A whitespace-only prompt does not start a run');
});

test('tells the user when saved credentials cannot be read', async (t) => {
  const ui = await panel(t, {
    ports: {
      storage: {
        session: {
          get: async () => {
            throw new Error('Storage offline');
          },
        },
      },
    },
  });
  await settle();
  assert.equal(
    ui.text('notice-message'),
    'Saved model settings are unavailable.',
    'A storage error with no model offers setup',
  );
});

test('restoring credentials respects an edit made while storage was loading', async (t) => {
  const saved = deferred();
  const ui = await panel(t, { ports: { storage: { session: { get: () => saved.promise } } } });
  ui.node('model').value = 'unsaved-edit';
  ui.event('model', 'input');
  saved.resolve({ ainsepModel: model });
  await settle();
  assert.equal(ui.node('model').value, 'unsaved-edit', 'Loading credentials preserves an in-progress edit');
  assert.equal(
    ui.text('model-label'),
    `OpenAI compatible · ${model.model} · Default effort`,
    'The restored model is used for chat',
  );
});

for (const storageOutcome of ['saved settings', 'storage error']) {
  test(`late ${storageOutcome} does not replace a newly saved model`, async (t) => {
    const saved = deferred();
    const set = t.mock.fn(async () => {});
    const ui = await panel(t, { ports: { storage: { session: { get: () => saved.promise, set } } } });
    enterModel(ui, { model: 'new-model' });
    await settle();
    if (storageOutcome === 'saved settings') saved.resolve({ ainsepModel: model });
    else saved.reject(new Error('Storage offline'));
    await settle();
    assert.equal(set.mock.callCount(), 1, 'The newer model was saved');
    assert.equal(
      ui.text('model-label'),
      'OpenAI compatible · new-model · Default effort',
      'Late restoration leaves the new model selected',
    );
  });
}

function chatRows(ui) {
  return [...ui.node('messages').children].map((row) => [row.dataset.role, row.textContent]);
}

function prompt(ui, text) {
  ui.node('prompt').value = text;
  ui.event('prompt-form', 'submit');
}

test('chat sends prompts to the background and renders progress, pause, stop and Clear', async (t) => {
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: model }) } } } });
  await ui.clock.run(30);
  assert.equal(ui.node('model').value, model.model);
  ui.node('prompt').value = '  What is on the tab?  ';
  assert.equal(ui.key('prompt', 'a'), true);
  assert.equal(ui.key('prompt', 'Enter', { shiftKey: true }), true);
  assert.equal(ui.key('prompt', 'Enter', { isComposing: true }), true);
  assert.equal(ui.key('prompt', 'Enter', { repeat: true }), false);
  assert.deepEqual(ui.commands(), []);

  assert.equal(ui.key('prompt', 'Enter'), false);
  assert.equal(ui.text('chat-status'), 'Waiting for the model…');
  assert.equal(ui.node('send').disabled, true);
  await settle();
  assert.deepEqual(ui.commands(), [{ type: 'start-chat', prompt: 'What is on the tab?' }]);
  assert.equal(ui.node('prompt').value, '');
  const messages = [
    { role: 'user', text: 'What is on the tab?' },
    { role: 'assistant', text: 'Looking' },
  ];
  await ui.refresh({ ...ui.env.state, chat: { messages, running: true } });
  assert.equal(ui.text('chat-status'), 'Waiting for the model…');
  await ui.refresh({ ...ui.env.state, chat: { messages, running: true, tool: 'browser_page_text' } });
  assert.equal(ui.text('chat-status'), 'Read page text');
  await ui.refresh({ ...ui.env.state, chat: { messages, running: true, tool: 'list_connected_browsers' } });
  assert.equal(ui.text('chat-status'), 'Listed connected browsers');
  prompt(ui, 'Another question');
  ui.event('clear', 'click');
  assert.equal(ui.commands().length, 1);
  assert.equal(ui.node('pause-task').hidden, false);

  ui.env.respond = ({ type, args }) => {
    if (type === 'call') return { result: { paused: args.action === 'pause_task' } };
    if (type === 'stop') return { result: { tasks: 1 } };
    return ui.defaultReply({ type });
  };
  ui.click('pause-task');
  await settle();
  assert.equal(ui.text('pause-task'), 'Resume task');
  ui.click('pause-task');
  await settle();
  assert.equal(ui.text('pause-task'), 'Pause task');
  ui.click('stop');
  await settle();
  assert.equal(ui.commands().at(-1).type, 'stop');
  assert.equal(ui.text('stop-message'), 'Stopped 1 sidebar task.');
  await ui.refresh({
    ...ui.env.state,
    chat: { messages: [...messages, { role: 'error', text: 'Run stopped.' }], running: false },
  });
  assert.deepEqual(chatRows(ui), [
    ['user', 'What is on the tab?'],
    ['assistant', 'Looking'],
  ]);
  assert.equal(ui.text('notice-message'), 'Run stopped.');
  ui.click('dismiss-notice');
  await ui.refresh({
    ...ui.env.state,
    chat: {
      messages: [{ ...messages[0], text: 'Updated prompt' }, messages[1], { role: 'error', text: 'Run stopped.' }],
    },
  });
  assert.equal(ui.node('notice').hidden, true, 'A dismissed error stays dismissed when other messages change');
  assert.equal(ui.node('send').disabled, false);
  assert.equal(ui.node('pause-task').hidden, true);
  ui.click('clear');
  await settle();
  assert.equal(ui.commands().at(-1).type, 'clear-chat');
  await ui.refresh({ ...ui.env.state, chat: undefined });
  assert.deepEqual(chatRows(ui), []);
  assert.equal(ui.node('send').hidden, true);
});

test('restores a completed transcript and durable task history when the sidebar reopens', async (t) => {
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: model }) } } } });
  await ui.clock.run(30);
  await ui.refresh({
    ...ui.env.state,
    chat: { messages: [{ role: 'assistant', text: 'Saved reply' }], running: false },
    tasks: [
      {
        prompt: '<strong>Prior task A</strong>',
        outcome: 'completed',
        result: 'Saved reply',
        tabs: [7],
        steps: [{ name: 'browser_click', outcome: 'completed' }],
      },
      { prompt: 'Prior task B', outcome: 'interrupted', tabs: [], steps: [] },
    ],
  });
  assert.deepEqual(chatRows(ui), [['assistant', 'Saved reply']]);
  await ui.refresh({
    ...ui.env.state,
    chat: { messages: [{ role: 'assistant', text: 'Updated reply' }], running: false },
  });
  assert.deepEqual(chatRows(ui), [['assistant', 'Updated reply']]);
  const list = ui.node('task-history');
  assert.match(
    list.textContent,
    /Completed<strong>Prior task A<\/strong>Tab 7Clicked an element · completedSaved reply/,
  );
  assert.match(list.textContent, /interruptedPrior task BNo tabs used/);
  assert.equal(list.querySelector('strong'), null);
  ui.env.respond = ({ type }) => (type === 'start-chat' ? { error: 'Storage' } : ui.defaultReply({ type }));
  prompt(ui, 'Continue after storage failure');
  await settle();
  assert.equal(ui.text('notice-message'), 'Storage');
  assert.equal(ui.node('prompt').value, 'Continue after storage failure');
  assert.equal(ui.node('send').disabled, false);
});

test('a prompt submitted before the first refresh uses the same window ID as the reopened sidebar', async (t) => {
  const browserWindow = deferred();
  const currentWindow = t.mock.fn(() => browserWindow.promise);
  const ui = await panel(t, {
    ports: { ui: { currentWindow }, storage: { session: { get: async () => ({ ainsepModel: model }) } } },
  });
  await settle();
  prompt(ui, 'Start before the sidebar refreshes');
  await settle();
  assert.deepEqual(ui.messages, [], 'a task must wait for its browser window ID');
  assert.equal(currentWindow.mock.callCount(), 1, 'the prompt starts resolving the window immediately');

  const refreshing = ui.clock.run(30);
  await settle();
  assert.equal(currentWindow.mock.callCount(), 1, 'the prompt and state refresh share the same lookup');
  browserWindow.resolve({ id: 7 });
  await refreshing;
  await settle();
  const chat = ui.messages.find(({ type }) => type === 'start-chat');
  const state = ui.messages.find(({ type }) => type === 'state');
  assert.equal(chat.windowId, 7);
  assert.equal(state.windowId, chat.windowId, 'refresh reads the transcript from the same window scope');
});

test('the minimal header and composer expose the agent, secondary views, and dismissible notices', async (t) => {
  const ui = await panel(t);
  ui.env.state = { ...ui.env.state, nativeStatus: 'Connecting…' };
  await ui.clock.run(30);
  assert.equal(ui.node('stop').getAttribute('aria-label'), 'Stop all agents');
  assert.equal(ui.node('prompt').placeholder, 'How can I help you today?');
  assert.equal(ui.node('panel-menu').hidden, true);
  ui.click('more');
  assert.equal(ui.node('panel-menu').hidden, false);
  ui.document.dispatchEvent(new ui.window.KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
  assert.equal(ui.node('panel-menu').hidden, true);
  assert.equal(ui.document.activeElement, ui.node('more'));
  ui.click('more');
  ui.click('workflows-tab');
  assert.equal(ui.document.activeElement, ui.node('workflows-heading'));
  assert.equal(ui.node('workflow-settings').hidden, false);
  ui.click('workflows-back');
  assert.equal(ui.document.activeElement, ui.node('settings-workflows'));
  ui.click('chat-tab');
  ui.click('model-picker');
  ui.click('manage-model');
  assert.equal(ui.document.activeElement, ui.node('credentials-heading'));
  ui.click('chat-tab');
  assert.equal(ui.node('pane-chat').hidden, false);
  ui.click('model-picker');
  ui.click('choose-agent');
  assert.equal(ui.node('model-menu').hidden, true);
  assert.equal(ui.document.activeElement, ui.node('prompt'));
  prompt(ui, 'Are you connected?');
  assert.match(ui.text('notice-message'), /Connect the companion/u);
  ui.click('dismiss-notice');
  ui.click('model-picker');
  ui.click('manage-model');
  assert.equal(ui.node('pane-credentials').hidden, false);
  ui.click('clear');
  const icon = ui.node('companion-status');
  for (const [nativeStatus, state, label] of [
    ['Disconnected', 'off', 'Companion not connected'],
    ['Connecting…', 'pending', 'Companion connecting'],
    ['Companion not installed', 'off', 'Companion not connected'],
    ['Connected', 'connected', 'Companion connected'],
  ]) {
    await ui.refresh({ ...ui.env.state, nativeStatus, companionProfile: 'fixture' });
    assert.equal(icon.dataset.state, state);
    assert.equal(icon.getAttribute('aria-label'), label);
    assert.equal(ui.node('notice').hidden, true, 'normal connection changes do not interrupt chat');
  }
  ui.click('companion-status');
  assert.equal(ui.node('companion-setup').open, false);
  assert.equal(ui.node('pane-settings').hidden, false);
  assert.equal(ui.document.activeElement, ui.node('companion-heading'));
  assert.match(ui.text('companion-install-command'), /ainsep.mjs install/u);
  assert.equal(ui.node('companion-install-profile').textContent, ' --profile fixture');
  ui.click('chat-tab');
  assert.equal(ui.text('model-label'), 'Connected agent (MCP)');
  ui.node('prompt').value = 'Look at the fixture';
  ui.event('prompt', 'input');
  assert.equal(ui.node('send').hidden, false);
  ui.click('send');
  await settle();
  assert.equal(ui.node('send').hidden, true);
  assert.deepEqual(ui.commands(), [{ type: 'agent-chat', prompt: 'Look at the fixture' }]);

  const messages = [
    { role: 'step', agent: 'Fixture agent', text: 'Legacy step' },
    { role: 'assistant', agent: 'Fixture agent', text: '<b>Done</b>' },
  ];
  await ui.refresh({ ...ui.env.state, chat: { messages } });
  assert.equal(ui.document.querySelector('#messages b'), null);
  assert.equal(ui.text('messages'), 'Fixture agent<b>Done</b>');
  await ui.refresh({ ...ui.env.state, nativeStatus: 'Companion version mismatch' });
  assert.match(ui.text('notice-message'), /Reinstall it from Settings/u);
  ui.click('dismiss-notice');
  await ui.refresh(ui.env.state);
  assert.equal(ui.node('notice').hidden, true);
});

test('provider without a required key remains selectable but cannot send', async (t) => {
  const saved = { provider: 'gemini', endpoint: '', model: 'fixture', effort: 'high', key: '' };
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: saved }) } } } });
  await ui.clock.run(30);
  await ui.refresh({ ...ui.env.state, nativeStatus: 'Connected' });
  assert.equal(ui.text('model-label'), 'Connected agent (MCP)', 'No key favors the companion');
  ui.click('model-picker');
  ui.click('choose-provider');
  assert.equal(ui.text('model-label'), 'Google Gemini · fixture · High');
  prompt(ui, 'Do work');
  assert.equal(ui.node('notice').hidden, true);
  assert.deepEqual(ui.commands(), []);
});
