// jsdom supplies the chat and model forms from the Firefox panel markup, with scripts inactive.
// The tests drive form events and focus directly, which requires no layout API stubs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { panel } from '../../../fixtures/firefox-panel.mjs';
import { deferred, settle } from '../../../fixtures/panel-dom.mjs';
import { providerDefaults } from '../../../../src/core/providers.js';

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
  assert.equal(ui.node('pane-credentials').hidden, false, 'An unconfigured chat opens the credentials pane');
  assert.equal(ui.document.activeElement, ui.node('provider'), 'The provider field gains focus');
  assert.equal(
    ui.text('notice'),
    'Choose a model before sending a message.',
    'Missing configuration explains the next step',
  );
  ui.node('provider').value = 'gemini';
  ui.event('provider', 'change');
  assert.equal(ui.node('endpoint-label').hidden, true, 'Gemini supplies its endpoint');
  assert.equal(ui.node('endpoint').required, false, 'The hidden endpoint is no longer required');

  assert.equal(enterModel(ui, { model: ' ' }), false, 'The panel handles model form submission');
  assert.equal(ui.text('notice'), 'Enter a model ID.', 'Invalid models are rejected before permissions');
  ui.ports.permissions.request.mock.mockImplementation(async () => false);
  enterModel(ui);
  await settle();
  assert.equal(
    ui.text('notice'),
    'The browser did not grant access to the model endpoint.',
    'Permission denial is surfaced',
  );
  assert.equal(ui.ports.storage.session.set.mock.callCount(), 0, 'Denied settings are never stored');

  ui.ports.permissions.request.mock.mockImplementation(async () => true);
  enterModel(ui, { provider: 'gemini', endpoint: '', model: '  local-model  ', key: '  sample  ' });
  await settle();
  assert.deepEqual(
    ui.ports.permissions.request.mock.calls.at(-1).arguments,
    [{ origins: ['https://generativelanguage.googleapis.com/*'] }],
    'The permission scope comes from the provider default',
  );
  assert.deepEqual(
    ui.ports.storage.session.set.mock.calls.at(-1).arguments,
    [{ ainsepModel: { provider: 'gemini', endpoint: '', model: 'local-model', key: 'sample' } }],
    'Saved model settings are trimmed and stored in the session',
  );
  assert.equal(ui.node('pane-chat').hidden, false, 'Saving returns to chat');
  assert.equal(ui.document.activeElement, ui.node('prompt'), 'Saving focuses the chat prompt');
  assert.equal(ui.text('chat-status'), 'Model: local-model', 'The saved model name appears in chat');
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
    ui.text('chat-status'),
    'Saved model settings are unavailable. Open API key to set up Chat.',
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
  assert.equal(ui.text('chat-status'), `Model: ${model.model}`, 'The restored model is used for chat');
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
    assert.equal(ui.text('chat-status'), 'Model: new-model', 'Late restoration leaves the new model selected');
  });
}

const completion = (message) => ({ ok: true, json: async () => ({ choices: [{ message }] }) });

function chatRows(ui) {
  return [...ui.node('messages').children].map((row) => [row.dataset.role, row.textContent]);
}

function prompt(ui, text) {
  ui.node('prompt').value = text;
  ui.event('prompt-form', 'submit');
}

test('chat submits on Enter, renders tool progress and replies, and retains then clears history', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion({ content: 'Second answer' }));
  fetch.mock.mockImplementationOnce(async () =>
    completion({
      content: 'Checking the tab',
      tool_calls: [{ id: 'tool-1', function: { name: 'browser_snapshot', arguments: '{"tabId":17}' } }],
    }),
  );
  fetch.mock.mockImplementationOnce(async () => completion({ content: 'First answer' }), 1);
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: model }) } } } });
  await ui.clock.run(30);
  assert.equal(ui.node('model').value, model.model, 'Restoration fills the model field');
  assert.equal(ui.node('endpoint').value, model.endpoint, 'Restoration fills the compatible endpoint');
  ui.env.respond = ({ type }) => (type === 'call' ? undefined : ui.defaultReply({ type }));

  ui.node('prompt').value = '  What is on the tab?  ';
  assert.equal(ui.key('prompt', 'a'), true, 'Ordinary editing keystrokes are left alone');
  assert.equal(ui.key('prompt', 'Enter', { shiftKey: true }), true, 'Shift+Enter can insert a newline');
  assert.equal(ui.key('prompt', 'Enter', { isComposing: true }), true, 'Enter can finish an IME composition');
  assert.equal(ui.key('prompt', 'Enter', { repeat: true }), false, 'Repeated Enter does not insert a newline');
  assert.equal(fetch.mock.callCount(), 0, 'Editing, composition and repeats do not submit');

  assert.equal(ui.key('prompt', 'Enter'), false, 'Plain Enter submits without inserting a newline');
  assert.equal(ui.text('chat-status'), 'Waiting for the model…', 'A pending model request shows progress');
  assert.equal(ui.node('send').disabled, true, 'Sending is disabled during the run');
  await settle();
  assert.equal(ui.text('chat-status'), 'snapshot', 'Tool progress is shown without the browser prefix');
  assert.deepEqual(
    ui.commands(),
    [{ type: 'call', name: 'browser_snapshot', args: { tabId: 17 } }],
    'The model call is forwarded through the panel channel',
  );
  const { id } = ui.messages.at(-1);
  ui.event('clear', 'click');
  ui.node('prompt').value = 'Another question';
  assert.equal(ui.key('prompt', 'Enter'), false, 'Enter while busy is consumed without submitting');
  assert.equal(ui.event('prompt-form', 'submit'), false, 'The submit handler also guards an active run');
  assert.equal(fetch.mock.callCount(), 1, 'Neither submit path starts another run while busy');
  assert.deepEqual(
    chatRows(ui),
    [
      ['user', 'What is on the tab?'],
      ['assistant', 'Checking the tab'],
    ],
    'Clearing during a run preserves the question and partial answer',
  );

  ui.channels[0].receive({ id, result: { frames: [] } });
  await settle();
  assert.equal(ui.text('chat-status'), model.model, 'Completion restores the selected model status');
  assert.equal(ui.node('send').disabled, false, 'Completion enables sending');
  assert.equal(ui.node('clear').disabled, false, 'Completion enables clearing messages');
  assert.deepEqual(
    chatRows(ui).at(-1),
    ['assistant', 'First answer'],
    'The completed answer is added to the transcript',
  );

  ui.event('prompt-form', 'submit');
  await settle();
  const followUp = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body).messages;
  assert.equal(followUp[1].content, 'What is on the tab?', 'Follow-up requests include prior chat history');
  assert.equal(followUp.at(-1).content, 'Another question', 'The pending question was preserved while chat was busy');
  ui.click('clear');
  assert.deepEqual(chatRows(ui), [], 'Clear empties the transcript');
  assert.equal(ui.node('clear').disabled, true, 'Clear is disabled once the transcript is empty');
  prompt(ui, 'Fresh question');
  await settle();
  const fresh = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body).messages;
  assert.deepEqual(
    fresh.slice(1),
    [{ role: 'user', content: 'Fresh question' }],
    'Clear also discards history sent to the model',
  );
});

test('stopping chat cancels an in-flight tool even when the cancel post fails', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    completion({
      tool_calls: [{ id: 'tool-1', function: { name: 'browser_snapshot', arguments: '{}' } }],
    }),
  );
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: model }) } } } });
  await ui.clock.run(30);
  ui.env.respond = ({ type }) => {
    if (type === 'call') return undefined;
    if (type === 'cancel') throw new Error('Channel rejected cancel');
    return ui.defaultReply({ type });
  };
  prompt(ui, 'Inspect the tab');
  await settle();
  const { id } = ui.messages.at(-1);
  ui.click('stop');
  await settle();
  assert.deepEqual(
    ui.commands().slice(-2),
    [{ type: 'cancel', callId: id }, { type: 'stop' }],
    'Stop cancels the tool request before sending the general stop',
  );
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true, 'The provider request signal is aborted');
  assert.deepEqual(chatRows(ui).at(-1), ['error', 'Run stopped.'], 'Cancel post failure still ends the local run');
  assert.equal(ui.node('send').disabled, false, 'Stopping restores the chat controls');
  ui.channels[0].receive({ id, result: {} });
  assert.equal(fetch.mock.callCount(), 1, 'The cancelled run ignores any late tool response');
});

test('saving a model aborts the old provider request and uses the replacement model', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion({ content: 'Replacement answer' }));
  fetch.mock.mockImplementationOnce(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
  const set = t.mock.fn(async () => {});
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: model }), set } } } });
  await ui.clock.run(30);
  prompt(ui, 'Old request');
  await settle();
  enterModel(ui, { model: 'replacement' });
  await settle();
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true, 'Saving aborts the active provider request');
  assert.equal(set.mock.callCount(), 1, 'Saving persists the replacement credentials once');
  prompt(ui, 'New request');
  await settle();
  const sent = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
  assert.equal(sent.model, 'replacement', 'The next request uses the replacement model');
  assert.deepEqual(
    sent.messages.slice(1),
    [{ role: 'user', content: 'New request' }],
    'Model changes reset prior history',
  );
});

test('reports a failed model response and an incomplete saved configuration', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503 }));
  const ui = await panel(t, {
    ports: {
      storage: {
        session: {
          get: async () => ({ ainsepModel: { ...model, model: undefined } }),
          set: async () => {},
        },
      },
    },
  });
  await ui.clock.run(30);
  prompt(ui, 'Try the saved model');
  await settle();
  assert.deepEqual(
    chatRows(ui).at(-1),
    ['error', 'Enter a model ID.'],
    'An incomplete saved configuration fails before fetching',
  );
  assert.equal(ui.text('chat-status'), '', 'An absent model name leaves the status blank after the run');
  assert.equal(fetch.mock.callCount(), 0, 'An invalid configuration never calls a provider');
  enterModel(ui);
  await settle();
  prompt(ui, 'Retry with settings');
  await settle();
  assert.deepEqual(
    chatRows(ui).at(-1),
    ['error', 'Model request failed (HTTP 503). Check the model and credentials.'],
    'Provider failures surface without a cancellation message',
  );
});

test('pause and resume keep an active sidebar task waiting at its next checkpoint', async (t) => {
  const completed = deferred();
  const fetch = t.mock.method(globalThis, 'fetch', () => completed.promise);
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: model }) } } } });
  await ui.clock.run(30);
  let paused = false;
  ui.env.respond = ({ type, args }) => {
    if (type === 'wait-task' && paused) return undefined;
    if (type !== 'call') return ui.defaultReply({ type });
    paused = args.action === 'pause_task';
    return { result: { paused } };
  };
  prompt(ui, 'Wait for me');
  await settle();
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(ui.node('pause-task').hidden, false);
  ui.event('pause-task', 'click');
  await settle();
  assert.equal(ui.text('pause-task'), 'Resume task');
  completed.resolve(completion({ content: 'Completed after resume' }));
  await settle();
  assert.equal(ui.node('send').disabled, true);
  const checkpoint = ui.messages.at(-1);
  assert.equal(checkpoint.type, 'wait-task');
  ui.event('pause-task', 'click');
  await settle();
  assert.equal(ui.text('pause-task'), 'Pause task');
  ui.channels[0].receive({ id: checkpoint.id });
  await settle();
  assert.equal(ui.node('pause-task').hidden, true);
  assert.deepEqual(chatRows(ui).at(-1), ['assistant', 'Completed after resume']);
});

test('sidebar records task state and renders prior tasks in Activity', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => completion({ content: 'Result' }));
  fetch.mock.mockImplementationOnce(async () =>
    completion({ tool_calls: [{ id: 'fixture', function: { name: 'browser_list_tabs', arguments: '{}' } }] }),
  );
  const ui = await panel(t, { ports: { storage: { session: { get: async () => ({ ainsepModel: model }) } } } });
  await ui.clock.run(30);
  ui.env.respond = ({ type }) => {
    if (type === 'begin-task') return { result: 'task' };
    if (type === 'call') return { result: { tabs: [] } };
    return ui.defaultReply({ type });
  };
  prompt(ui, 'Remember my task');
  await settle();
  const call = ui.messages.find(({ type }) => type === 'call');
  assert.equal(call.taskId, 'task');
  const finish = ui.messages.find(({ type }) => type === 'finish-task');
  assert.equal(finish.taskId, 'task');
  assert.equal(finish.outcome, 'completed');
  await ui.refresh({
    ...ui.env.state,
    tasks: [
      {
        prompt: '<strong>Prior task A</strong>',
        outcome: 'completed',
        tabs: [7],
        steps: [{ name: 'browser_click', outcome: 'completed' }],
      },
      { prompt: 'Prior task B', outcome: 'interrupted', tabs: [], steps: [] },
    ],
  });
  const list = ui.node('task-history');
  assert.match(list.textContent, /<strong>Prior task A<\/strong> · completedTabs 7browser_click · completed/);
  assert.match(list.textContent, /Prior task B · interruptedNo tabs used/);
  assert.equal(list.querySelector('strong'), null);
  ui.env.respond = ({ type }) => (type === 'begin-task' ? { error: 'Storage' } : ui.defaultReply({ type }));
  prompt(ui, 'Continue after storage failure');
  await settle();
  assert.equal(ui.node('send').disabled, false);
});
