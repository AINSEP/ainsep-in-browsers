// jsdom supplies the API keys tab and composer from the Firefox panel markup. The panel talks to a
// fake background, so no real key, Keychain or provider is involved.
import assert from 'node:assert/strict';
import test from 'node:test';
import { panel as firefoxPanel } from '../../../fixtures/firefox-panel.mjs';
import { panelState, savedKey, savedKeys, settle } from '../../../fixtures/panel-dom.mjs';
import { providerDefaults } from '../../../../src/core/providers.js';

const work = { ...savedKey, id: 'work', name: 'Work' };
const claude = {
  ...savedKey,
  id: 'claude',
  name: 'Claude',
  provider: 'anthropic',
  endpoint: '',
  model: 'example-model',
  effort: 'high',
  storage: 'keychain',
};
const local = {
  ...savedKey,
  id: 'local',
  name: 'Local',
  endpoint: 'http://localhost:11434/v1/chat/completions',
  storage: 'none',
  effort: 'low',
};
const noKeys = () => savedKeys([], { defaultId: undefined });

async function open(t, keys = noKeys(), replies = {}) {
  const ui = await firefoxPanel(t, { state: panelState({ keys }) });
  ui.env.respond = (message) => replies[message.type]?.(message) ?? ui.defaultReply(message);
  ui.window.confirm = t.mock.fn(() => true);
  await ui.clock.run(30);
  return ui;
}

const card = (ui, id) => ui.document.querySelector(`#key-list [data-key-id="${id}"]`);
const action = (ui, id, name) => card(ui, id).querySelector(`[data-focus-control="${name}"]`);
const choice = (ui, id) => ui.document.querySelector(`#model-keys [data-key-id="${id}"]`);
const fill = (ui, values) => {
  for (const [id, value] of Object.entries(values)) ui.node(id).value = value;
};
const submit = (ui) => ui.event('model-form', 'submit');

function sendPrompt(ui, text) {
  ui.node('prompt').value = text;
  ui.event('prompt-form', 'submit');
}

test('with no saved key the form is open and chat points to it', async (t) => {
  const ui = await open(t);
  assert.equal(ui.node('prompt').disabled, true);
  assert.equal(ui.node('compose-actions').hidden, true);
  sendPrompt(ui, 'Hello');
  assert.deepEqual(ui.commands(), []);
  ui.click('chat-add-key');
  assert.equal(ui.node('pane-keys').hidden, false);
  assert.equal(ui.document.activeElement, ui.node('keys-heading'));
  assert.equal(ui.node('model-settings').hidden, false);
  assert.equal(ui.node('cancel-key').hidden, true);
  assert.equal(ui.node('keys-session-note').hidden, false);
  assert.equal(ui.text('key-form-title'), 'Add key');
  assert.equal(ui.text('api-key-help'), 'This session only');
  assert.equal(ui.node('key-list').childElementCount, 0);
  assert.equal(ui.node('endpoint').value, providerDefaults.openai);
  assert.equal(ui.node('endpoint').required, true);
  fill(ui, { provider: 'gemini' });
  ui.event('provider', 'change');
  assert.equal(ui.node('endpoint-label').hidden, true);
  assert.equal(ui.node('endpoint').required, false);
});

test('saving checks the model and the permission, sends the key once and empties the field', async (t) => {
  const ui = await open(t, noKeys(), { 'key-save': () => ({ result: { keyId: 'claude' } }) });
  fill(ui, { 'key-name': '  Claude  ', provider: 'anthropic', model: ' ', key: ' fixture-value ' });
  assert.equal(submit(ui), false);
  await settle();
  assert.equal(ui.text('notice-message'), 'Enter a model ID.');
  assert.equal(ui.ports.permissions.request.mock.callCount(), 0);

  ui.ports.permissions.request.mock.mockImplementation(async () => false);
  fill(ui, { model: 'example-model', effort: 'high' });
  submit(ui);
  await settle();
  assert.equal(ui.text('notice-message'), 'The browser did not grant access to the model endpoint.');
  assert.deepEqual(ui.commands(), []);

  ui.ports.permissions.request.mock.mockImplementation(async () => true);
  submit(ui);
  await settle();
  assert.deepEqual(ui.ports.permissions.request.mock.calls.at(-1).arguments, [
    { origins: ['https://api.anthropic.com/*'] },
  ]);
  const [{ endpoint, ...saved }] = ui.commands();
  assert.equal(endpoint, providerDefaults.openai, 'the background drops the endpoint for this provider');
  assert.deepEqual(saved, {
    type: 'key-save',
    name: 'Claude',
    provider: 'anthropic',
    model: 'example-model',
    effort: 'high',
    key: 'fixture-value',
  });
  assert.equal(ui.node('key').value, '');
  assert.equal(ui.node('notice').hidden, true);

  await ui.refresh(panelState({ keys: savedKeys([work, claude]) }));
  assert.equal(ui.text('model-label'), 'Claude', 'the key just saved answers next');
  assert.equal(ui.node('prompt').disabled, false);
});

test('a failed save is reported and keeps what was typed', async (t) => {
  const ui = await open(t, noKeys(), { 'key-save': () => ({ error: 'Storage' }) });
  fill(ui, { 'key-name': 'Work', model: 'fixture-model', key: 'fixture-value' });
  submit(ui);
  await settle();
  assert.equal(ui.text('notice-message'), 'Storage');
  assert.equal(ui.node('key').value, 'fixture-value');
});

test('cards describe each key without showing its value', async (t) => {
  const stored = [
    work,
    claude,
    local,
    { ...claude, id: 'away', effort: 'medium', ready: false },
    { ...work, id: 'gone', ready: false },
  ];
  const ui = await open(t, savedKeys(stored, { persistent: true }));
  assert.match(card(ui, 'work').textContent, /Work.*Default.*fixture-model · Default effort.*This session only/u);
  assert.match(card(ui, 'claude').textContent, /Anthropic · example-model · High.*Saved in Keychain/u);
  assert.match(card(ui, 'local').textContent, /· Low.*No API key/u);
  assert.match(card(ui, 'away').textContent, /· Medium.*Connect the companion to use this key/u);
  assert.match(card(ui, 'gone').textContent, /Enter this key again/u);
  assert.equal(action(ui, 'work', 'makeDefault'), null);
  assert.equal(ui.node('model-settings').hidden, true);
  assert.equal(ui.node('keys-session-note').hidden, true);
  assert.equal(choice(ui, 'away'), null, 'only usable keys are offered to chat');

  const first = card(ui, 'work');
  await ui.refresh(panelState({ keys: savedKeys(stored, { persistent: true }) }));
  assert.equal(card(ui, 'work'), first, 'an unchanged poll keeps the buttons in place');
});

test('the effort list offers the levels of the chosen provider', async (t) => {
  const ui = await open(t, noKeys());
  const offered = () => [...ui.node('effort').options].filter(({ disabled }) => !disabled).map(({ value }) => value);
  const pick = (provider) => {
    ui.node('provider').value = provider;
    ui.event('provider', 'change');
  };
  pick('openai');
  assert.deepEqual(offered(), ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  ui.node('effort').value = 'none';
  pick('anthropic');
  assert.deepEqual(offered(), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(ui.node('effort').value, '');
  ui.node('effort').value = 'max';
  pick('gemini');
  assert.deepEqual(offered(), ['', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(ui.node('effort').value, '');
  ui.node('effort').value = 'high';
  pick('openai');
  assert.equal(ui.node('effort').value, 'high');
});

test('editing keeps the saved key unless a new one is typed', async (t) => {
  const keys = savedKeys([claude, local], { persistent: true });
  const ui = await open(t, keys, { 'key-save': () => ({ result: { keyId: 'claude' } }) });
  action(ui, 'claude', 'edit').click();
  assert.equal(ui.text('key-form-title'), 'Edit key');
  assert.equal(ui.text('api-key-help'), 'Saved in your Mac’s Keychain. It is never shown again.');
  assert.equal(ui.node('key-name').value, 'Claude');
  assert.equal(ui.node('effort').value, 'high');
  assert.equal(ui.node('key').value, '');
  assert.equal(ui.node('key').placeholder, 'Leave blank to keep the saved key');
  assert.equal(ui.document.activeElement, ui.node('key-name'));
  submit(ui);
  await settle();
  assert.equal(ui.commands()[0].keyId, 'claude');
  assert.equal(ui.commands()[0].key, '');
  assert.equal(ui.node('model-settings').hidden, true);

  action(ui, 'local', 'edit').click();
  assert.equal(ui.node('key').placeholder, '');
  ui.click('cancel-key');
  assert.equal(ui.node('model-settings').hidden, true);
  ui.click('add-key');
  assert.equal(ui.node('key-name').value, '');
  assert.equal(ui.text('key-form-title'), 'Add key');

  action(ui, 'local', 'edit').click();
  await ui.refresh(panelState({ keys: savedKeys([claude], { persistent: true }) }));
  assert.equal(ui.node('model-settings').hidden, true, 'the edited key was removed elsewhere');
});

test('choosing the default and deleting go to the background, and deleting asks first', async (t) => {
  const failing = { 'key-delete': () => ({ error: 'Storage' }) };
  const ui = await open(t, savedKeys([work, claude]), failing);
  action(ui, 'claude', 'makeDefault').click();
  await settle();
  assert.deepEqual(ui.commands(), [{ type: 'key-default', keyId: 'claude' }]);

  ui.window.confirm = () => false;
  action(ui, 'claude', 'delete').click();
  await settle();
  assert.equal(ui.commands().length, 1);

  ui.window.confirm = t.mock.fn(() => true);
  action(ui, 'claude', 'delete').click();
  await settle();
  assert.deepEqual(ui.window.confirm.mock.calls[0].arguments, ['Delete the key “Claude”?']);
  assert.deepEqual(ui.commands().at(-1), { type: 'key-delete', keyId: 'claude' });
  assert.equal(ui.text('notice-message'), 'Storage');
});

test('the composer sends to the chosen key, falling back to the default and then any usable one', async (t) => {
  const ui = await open(t, savedKeys([work, claude], { defaultId: 'claude' }));
  assert.equal(ui.text('model-label'), 'Claude');
  ui.click('model-picker');
  const chosen = choice(ui, 'work');
  assert.equal(chosen.textContent, 'Work · fixture-model');
  chosen.click();
  assert.equal(ui.node('model-menu').hidden, true);
  assert.equal(ui.document.activeElement, ui.node('prompt'));
  assert.equal(chosen.getAttribute('aria-pressed'), 'true');
  sendPrompt(ui, '   ');
  sendPrompt(ui, 'First');
  await settle();
  assert.deepEqual(ui.commands(), [{ type: 'start-chat', prompt: 'First', keyId: 'work' }]);

  await ui.refresh(panelState({ keys: savedKeys([claude], { defaultId: 'claude' }) }));
  assert.equal(ui.text('model-label'), 'Claude');
  await ui.refresh(panelState({ keys: savedKeys([local], { defaultId: 'claude' }) }));
  assert.equal(ui.text('model-label'), 'Local');
});

test('a running chat keeps its controls after its key stops being usable', async (t) => {
  const ui = await open(t, savedKeys([work]));
  const gone = savedKeys([{ ...work, ready: false }]);
  const messages = [{ role: 'user', text: 'Work on it' }];
  await ui.refresh(panelState({ keys: gone, chat: { messages, running: true } }));
  assert.equal(ui.node('pause-task').hidden, false);
  assert.equal(ui.node('chat-add-key').hidden, true);
  await ui.refresh(panelState({ keys: gone, chat: { messages, running: false } }));
  assert.equal(ui.node('chat-add-key').hidden, false);
  assert.equal(ui.node('messages').childElementCount, 0);
});
