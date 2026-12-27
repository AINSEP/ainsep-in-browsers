// jsdom supplies the DOM from the Firefox panel markup with scripts inactive.
// These controls do not need layout stubs. Visibility, file reads, and timers are controlled by the tests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { panel } from '../../../fixtures/firefox-panel.mjs';
import { ownedTab, panelState, savedKey, savedKeys, settle } from '../../../fixtures/panel-dom.mjs';

test('panel startup requires a window in its options', async () => {
  const { startPanel } = await import('../../../../src/core/panel/panel-core.js?missing-window');
  assert.throws(
    () => startPanel({}),
    (error) =>
      error instanceof TypeError && error.message === "Cannot read properties of undefined (reading 'document')",
  );
});

test('coalesces refreshes, handles invalid window IDs, and retries a timed-out state request', async (t) => {
  const currentWindow = t.mock.fn(async () => ({ id: 7 }));
  currentWindow.mock.mockImplementationOnce(async () => undefined);
  currentWindow.mock.mockImplementationOnce(async () => ({ id: 0 }), 1);
  const ui = await panel(t, { ports: { ui: { currentWindow } } });
  ui.focus();
  assert.equal(await ui.clock.run(30), 1, 'Startup and focus share one timer');
  assert.equal(ui.text('browser-status-message'), 'AINSEP could not identify this browser window.', 'Missing window');
  assert.equal(ui.node('connect').disabled, true, 'A failed startup disables companion controls');
  assert.equal(ui.node('browser-status-error').hidden, false, 'Window errors appear as a toast');
  ui.click('dismiss-browser-status');
  assert.equal(ui.node('browser-status-error').hidden, true);

  ui.click('retry-browser-status');
  await ui.clock.run(30);
  assert.equal(ui.channels.length, 0, 'A zero window ID never opens a channel');
  ui.env.respond = () => undefined;
  ui.click('retry-browser-status');
  await ui.clock.run(30);
  const initial = ui.messages.at(-1);
  assert.equal(initial.windowId, 7, 'State requests carry the resolved window ID');
  assert.equal(ui.node('retry-browser-status').disabled, true, 'Retry is disabled while waiting for state');
  ui.channels[0].receive({ id: 'unknown', result: 'ignore' });
  ui.channels[0].receive({ event: 'changed' });
  ui.focus();
  assert.equal(await ui.clock.run(30), 0, 'Concurrent refresh triggers queue a follow-up');
  await ui.clock.run(6500);
  assert.deepEqual(ui.commands(), [{ type: 'cancel', callId: initial.id }], 'Timeout cancels the exact state request');
  assert.equal(
    ui.text('browser-status-message'),
    'The AINSEP background did not respond.',
    'Timeout gets its own notice',
  );
  assert.equal(ui.node('retry-browser-status').disabled, false, 'Retry is restored when the request settles');
  ui.channels[0].receive({ id: initial.id, result: panelState({ active: undefined }) });
  ui.env.respond = ui.defaultReply;
  assert.equal(await ui.clock.run(30), 1, 'Queued changes dispatch one follow-up');
  assert.equal(ui.text('tab-title'), 'Fixture tab', 'The retry renders current state');
  assert.equal(ui.node('browser-status-error').hidden, true, 'A late reply and recovered state leave no error');
  assert.equal(currentWindow.mock.callCount(), 3, 'Only valid window IDs are cached for the life of the panel');

  ui.visibility(false);
  ui.clock.tickInterval(12_000);
  assert.equal(await ui.clock.run(30), 0, 'Hidden panels skip visibility and interval refreshes');
  ui.visibility(true);
  assert.equal(await ui.clock.run(30), 1, 'Becoming visible refreshes the panel');
  ui.clock.tickInterval(12_000);
  assert.equal(await ui.clock.run(30), 1, 'The interval refreshes a visible panel');
});

test('an already timed-out state request never opens a channel', async (t) => {
  const ui = await panel(t);
  ui.clock.timeout.mock.mockImplementation(() => AbortSignal.abort(new DOMException('Timed out', 'TimeoutError')));
  await ui.clock.run(30);
  assert.deepEqual(ui.channels, [], 'An expired signal prevents the panel from posting the request');
  assert.equal(
    ui.text('browser-status-message'),
    'The AINSEP background did not respond.',
    'The panel still reports the timeout',
  );
});

test('drops stale tab details on state errors and reconnects after a restart', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  ui.env.respond = ({ type }) => (type === 'state' ? { error: 'State rejected' } : undefined);
  await ui.refresh(panelState());
  assert.equal(ui.text('browser-status-message'), 'State rejected', 'Background error text is preserved');
  assert.equal(ui.text('tab-title'), 'Browser status unavailable', 'A stale title is replaced');
  assert.equal(ui.node('inspect').disabled, true, 'Failed refresh removes access to the previous tab outline');
  assert.equal(ui.node('workflow-unavailable').hidden, false, 'Failed refresh marks workflow state unavailable');
  ui.env.respond = ui.defaultReply;
  await ui.refresh(panelState());

  ui.env.respond = () => undefined;
  ui.click('release');
  const request = ui.messages.at(-1);
  const first = ui.channels[0];
  first.close();
  await settle();
  assert.deepEqual(ui.commands(), [{ type: 'release', tabId: 17 }], 'Release uses the active tab');
  assert.equal(
    ui.text('notice-message'),
    'AINSEP restarted. Share the tab again.',
    'Closing a channel rejects pending actions',
  );
  ui.env.respond = ui.defaultReply;
  assert.equal(await ui.clock.run(30), 1, 'A close schedules reconnection');
  assert.equal(ui.channels.length, 2, 'Recovery connects a fresh channel');
  first.close();
  first.receive({ id: request.id, result: {} });
  assert.equal(await ui.clock.run(30), 0, 'A stale channel cannot schedule another reconnect');
  ui.click('connect');
  await settle();
  assert.equal(ui.messages.at(-1).type, 'connect', 'The recovered channel can still send commands');
  assert.equal(ui.node('notice').hidden, true, 'A new action clears the restart notice');

  ui.env.respond = ({ type }) => {
    if (type === 'release') throw new Error('Post failed');
    return ui.defaultReply({ type });
  };
  ui.click('release');
  await settle();
  assert.equal(ui.text('notice-message'), 'Post failed', 'Posting errors are shown without a background reply');
});

test('switches panes and sends share, transfer, companion profile, handoff, and stop actions', async (t) => {
  const ui = await panel(t);
  ui.event('share', 'click');
  ui.click('clear-files');
  assert.deepEqual(ui.messages, [], 'Tab actions guard against an uninitialized view');
  await ui.clock.run(30);
  ui.click('settings-tab');
  assert.equal(ui.node('pane-settings').hidden, false, 'Click selects the settings pane');
  assert.equal(ui.document.activeElement.id, 'settings-heading', 'Settings receives focus');
  ui.click('activity-tab');
  assert.equal(ui.document.activeElement.id, 'activity-heading', 'History receives focus');
  ui.click('activity-tab');
  assert.equal(ui.document.activeElement.id, 'activity-heading', 'Reopening the selected history tab keeps it open');

  const handoff = { id: 'manual', tabId: 17, origin: ownedTab.origin, label: 'Sidebar', reason: 'Review the page' };
  await ui.refresh(
    panelState({
      active: { ...ownedTab, owner: 'another' },
      requests: [{ id: 'agent', label: 'Agent' }],
    }),
  );
  const request = ui.ports.permissions.request;
  request.mock.mockImplementation(async () => false);
  ui.click('add-tab');
  assert.equal(ui.node('share-menu').hidden, false);
  ui.click('chat-share');
  assert.equal(ui.node('share-menu').hidden, true);
  await settle();
  assert.equal(
    ui.text('notice-message'),
    'The browser did not grant access to this site.',
    'Tab permission denial is visible',
  );
  assert.deepEqual(ui.commands(), [], 'Permission denial sends no share command');
  assert.deepEqual(
    request.mock.calls.map(({ arguments: args }) => args[0]),
    [{ origins: ['https://fixture.test/*'] }],
    'Permission is requested for the selected origin',
  );

  request.mock.mockImplementation(async () => true);
  ui.click('share');
  ui.node('requests').querySelector('button').click();
  await settle();
  assert.deepEqual(
    ui.commands(),
    [
      { type: 'share', tabId: 17, origin: ownedTab.origin, owner: undefined, transfer: true },
      { type: 'share', tabId: 17, origin: ownedTab.origin, owner: 'agent', transfer: true },
    ],
    'Sharing targets the current tab, and requested agent',
  );

  await ui.refresh(panelState({ hasSiteAccess: true, active: { ...ownedTab, owner: undefined } }));
  ui.click('chat-share');
  await settle();
  assert.deepEqual(
    ui.commands().at(-1),
    { type: 'share', tabId: 17, origin: ownedTab.origin, owner: undefined, transfer: false },
    'Existing access permits sharing an unowned tab',
  );

  await ui.refresh(panelState({ handoffs: [handoff] }));
  ui.node('handoffs').querySelector('button').click();
  ui.node('companion-profile').value = 'fixture_profile';
  assert.equal(ui.event('companion-profile-form', 'submit'), false, 'Profile submission stays in the panel');
  ui.click('stop');
  await settle();
  assert.deepEqual(
    ui.commands().slice(-3),
    [
      { type: 'resume-handoff', handoffId: 'manual', tabId: 17 },
      { type: 'companion-profile', profile: 'fixture_profile' },
      { type: 'stop' },
    ],
    'Controls send their scoped messages',
  );
  assert.equal(request.mock.callCount(), 3, 'Existing tab access requires no permission prompt');

  await ui.refresh(panelState({ nativeEnabled: true }));
  ui.click('connect');
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'disconnect' }, 'Connected companions can be disconnected');
  ui.env.respond = () => ({ error: 'Profile rejected' });
  ui.event('companion-profile-form', 'submit');
  await settle();
  assert.equal(ui.text('notice-message'), 'Profile rejected', 'Profile submission surfaces background errors');
});

test('desktop alerts start on, can be toggled without a browser prompt and report storage failures', async (t) => {
  const prefs = {};
  const local = {
    get: async () => prefs,
    set: t.mock.fn(async (updates) => Object.assign(prefs, updates)),
  };
  const ui = await panel(t, { ports: { storage: { local } } });
  await ui.clock.run(30);
  assert.equal(ui.text('desktop-alerts-status'), 'On');
  ui.click('alert-toggle');
  await settle();
  assert.deepEqual(prefs, { ainsepDesktopAlerts: false });
  assert.equal(ui.text('desktop-alerts-status'), 'Off');
  assert.equal(ui.node('workflow-alerts'), null);
  await ui.refresh(panelState({ handoffs: [{ id: 'handoff', tabId: ownedTab.id, reason: 'login' }] }));
  const request = ui.node('handoffs');
  assert.equal(request.querySelectorAll('button').length, 2);
  request.querySelector('button:last-child').click();
  await settle();
  assert.deepEqual(prefs, { ainsepDesktopAlerts: true });
  assert.equal(request.querySelectorAll('button').length, 1);
  assert.equal(ui.text('desktop-alerts-status'), 'On');
  assert.equal(ui.ports.permissions.request.mock.callCount(), 0);
  local.set.mock.mockImplementation(async () => {
    throw Error('Storage is unavailable');
  });
  ui.click('alert-toggle');
  await settle();
  assert.equal(ui.text('notice-message'), 'Could not save your settings.');
  assert.equal(ui.text('desktop-alerts-status'), 'On');
});

function selectFiles(ui, ...files) {
  Object.defineProperty(ui.node('files'), 'files', { configurable: true, value: files });
  ui.event('files', 'change');
}

test('validates, reads, sends, and clears files attached to the active tab', async (t) => {
  const ui = await panel(t);
  const file = new ui.window.File(['fixture'], 'notes.txt', { type: 'text/plain' });
  let readError;
  let encoded = 'Zml4dHVyZQ==';
  class FileReader {
    readAsDataURL(selected) {
      assert.equal(selected, file);
      queueMicrotask(() => {
        if (readError) {
          this.error = readError;
          this.onerror();
        } else {
          this.result = `data:text/plain;base64,${encoded}`;
          this.onload();
        }
      });
    }
  }
  Object.defineProperty(ui.window, 'FileReader', { value: FileReader });
  selectFiles(ui, file);
  assert.deepEqual(ui.messages, [], 'An attachment event before state has no active target');
  await ui.clock.run(30);
  let fileClicks = 0;
  ui.node('files').addEventListener('click', () => fileClicks++);
  ui.click('attach');
  assert.equal(fileClicks, 1, 'Attach opens the input once');
  selectFiles(ui);
  assert.deepEqual(ui.commands(), [], 'An empty file selection is ignored');
  readError = new Error('Cannot read attachment');
  selectFiles(ui, file);
  await settle();
  assert.equal(ui.text('notice-message'), 'The file could not be read.', 'FileReader errors reach the notice');
  readError = undefined;
  selectFiles(ui, file);
  await settle();
  ui.click('clear-files');
  await settle();
  assert.equal(ui.node('notice').hidden, true, 'A successful attachment clears the error');
  assert.deepEqual(
    ui.commands(),
    [
      {
        type: 'attachments',
        tabId: 17,
        origin: ownedTab.origin,
        files: [{ name: 'notes.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }],
      },
      { type: 'attachments', tabId: 17, origin: ownedTab.origin, files: [] },
    ],
    'Attachments carry the tab and origin, with only the base64 payload and file metadata',
  );

  // One piece and a little more, so the selection has to travel in parts.
  encoded = 'A'.repeat(16 * 1024 * 1024 + 4);
  selectFiles(ui, file);
  await settle();
  const sent = ui.commands().slice(2);
  assert.deepEqual(
    sent.map(({ type, part }) => [type, part?.type, part?.data?.length]),
    [
      ['attachment-part', 'upload-file', undefined],
      ['attachment-part', 'upload-chunk', 16 * 1024 * 1024],
      ['attachment-part', 'upload-chunk', 4],
      ['attachments', undefined, undefined],
    ],
    'A large selection is sent in order, one message at a time',
  );
  assert.equal(sent.at(-1).upload, sent[0].part.id);
});

test('renders snapshot rows, ignores stale replies, and shows empty and error states', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const rows = [
    { role: 'button', label: 'Search' },
    { role: 'textbox', label: 'Notes', disabled: true, manual: true },
    { role: 'checkbox', label: 'Archive', disabled: true },
    { role: 'textbox', label: 'Code', manual: true },
  ];
  const snapshot = { frames: [{ elements: rows }], skippedFrames: 0 };
  ui.env.respond = ({ type }) => (type === 'call' ? { result: snapshot } : ui.defaultReply({ type }));
  ui.click('inspect');
  await settle();
  assert.deepEqual(
    [...ui.node('elements').children].map((row) => row.textContent),
    [
      'button · Search',
      'textbox · Notes (disabled) (manual)',
      'checkbox · Archive (disabled)',
      'textbox · Code (manual)',
    ],
    'Snapshot shows both plain and flagged rows',
  );
  assert.equal(ui.node('page-outline').open, true, 'An accepted snapshot opens the outline');
  assert.deepEqual(
    ui.commands().at(-1),
    { type: 'call', name: 'browser_snapshot', args: { tabId: 17 } },
    'Inspect scopes its call to the active tab',
  );
  await ui.refresh(panelState());
  assert.equal(ui.node('page-outline').hidden, false, 'Refreshing the same shared tab keeps its outline');
  snapshot.skippedFrames = 2;
  ui.click('inspect');
  await settle();
  assert.equal(
    ui.node('elements').lastChild.textContent,
    '2 frames outside this snapshot.',
    'Skipped frames are disclosed',
  );
  snapshot.frames = [];
  ui.click('inspect');
  await settle();
  assert.equal(
    ui.text('elements'),
    'No controls found in this snapshot.',
    'An empty snapshot replaces the prior results',
  );

  ui.env.respond = ({ type }) => (type === 'call' ? undefined : ui.defaultReply({ type }));
  for (const [active, description] of [
    [{ ...ownedTab, id: 99 }, 'active tab changed'],
    [{ ...ownedTab, owner: 'other-panel' }, 'ownership changed'],
    [undefined, 'active tab disappeared'],
  ]) {
    await ui.refresh(panelState());
    ui.click('inspect');
    const { id } = ui.messages.at(-1);
    await ui.refresh(panelState({ active }));
    ui.channels[0].receive({ id, result: { frames: [{ elements: rows }] } });
    await settle();
    assert.equal(ui.node('page-outline').hidden, true, `The stale reply is discarded when the ${description}`);
    assert.equal(
      ui.text('elements'),
      'No controls found in this snapshot.',
      'Stale data cannot replace the prior outline',
    );
  }
  await ui.refresh(panelState());
  ui.env.respond = () => ({ error: 'Snapshot unavailable' });
  ui.click('inspect');
  await settle();
  assert.equal(ui.text('notice-message'), 'Snapshot unavailable', 'Snapshot errors are visible');
});

test('workflow controls use the real select, confirmation, and replay forms', async (t) => {
  const recipe = {
    id: 'recipe',
    name: 'Fill notes',
    kind: 'recipe',
    origin: ownedTab.origin,
    path: '/notes',
    steps: [
      { action: 'click', label: 'Open notes' },
      { action: 'type', label: 'Notes' },
    ],
  };
  const state = panelState({ workflows: { items: [recipe], running: [], paused: true } });
  const ui = await panel(t, { state });
  await ui.clock.run(30);
  ui.click('settings-tab');
  ui.click('settings-workflows');
  const list = ui.node('workflow-list');
  const select = list.querySelector('select');
  assert.deepEqual(
    [...select.options].map(({ value }) => value),
    ['0', '60', '1440', '10080', 'custom'],
    'The rendered options retain their schedule values',
  );
  select.value = '1440';
  select.dispatchEvent(new ui.window.Event('change'));
  const [run, , remove] = list.querySelectorAll('button');
  run.click();
  const form = ui.node('replay-form');
  const input = form.querySelector('input');
  assert.equal(form.hidden, false, 'A workflow with typing opens a replay form');
  assert.equal(ui.document.activeElement, input, 'The first replay field gains focus');
  input.value = 'Fresh note';
  assert.equal(ui.event('replay-form', 'submit'), false, 'Submitting prevents navigation away from the panel');
  await settle();
  assert.equal(form.hidden, true, 'Submitting hides the replay form');
  ui.node('check-name').value = 'Check notes';
  ui.node('check-phrase').value = 'Fresh note';
  ui.event('check-form', 'submit');
  ui.click('record-action');
  ui.click('resume-schedule');
  let confirmed = false;
  const confirm = t.mock.method(ui.window, 'confirm', () => confirmed);
  remove.click();
  assert.equal(ui.commands().length, 5, 'Declining confirmation leaves the workflow scheduled');
  confirmed = true;
  remove.click();
  await settle();
  assert.deepEqual(
    confirm.mock.calls.at(-1).arguments,
    ['Delete “Fill notes” and its schedule?'],
    'The user confirms the named workflow',
  );
  assert.deepEqual(
    ui.commands(),
    [
      { type: 'workflow-schedule', workflowId: 'recipe', minutes: 1440 },
      { type: 'workflow-run', workflowId: 'recipe', tabId: 17, values: { 1: 'Fresh note' } },
      { type: 'workflow-check-create', tabId: 17, name: 'Check notes', phrase: 'Fresh note' },
      { type: 'workflow-record', tabId: 17 },
      { type: 'workflow-resume' },
      { type: 'workflow-remove', workflowId: 'recipe' },
    ],
    'Workflow controls pass selected values and exact tab or workflow IDs through the panel',
  );

  await ui.refresh(panelState({ workflows: { ...state.workflows, recording: { count: 2 } } }));
  ui.node('workflow-name').value = 'A saved recipe';
  ui.event('save-workflow', 'submit');
  ui.click('cancel-record');
  await settle();
  assert.deepEqual(
    ui.commands().slice(-2),
    [{ type: 'workflow-save', name: 'A saved recipe' }, { type: 'workflow-cancel' }],
    'Recording can be saved or discarded from the form',
  );
});

test('the sidebar can save, edit, run and delete shortcuts, and take over a tab', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const prompt = { id: 'prompt', kind: 'prompt', name: 'Read heading', prompt: 'Read the heading.' };
  const recipe = { id: 'recipe', kind: 'recipe', name: 'Run steps', origin: ownedTab.origin, path: '/', steps: [] };
  const check = { id: 'check', kind: 'check', name: 'Check', origin: ownedTab.origin, path: '/', phrase: 'Welcome' };
  await ui.refresh(panelState({ keys: savedKeys(), workflows: { items: [prompt, recipe, check], running: [] } }));
  ui.click('settings-tab');
  ui.click('take-over');
  assert.deepEqual(ui.commands().at(-1), { type: 'take-over', tabId: ownedTab.id });

  ui.click('settings-workflows');
  ui.click('new-shortcut');
  ui.node('shortcut-name').value = 'A new prompt';
  ui.node('shortcut-prompt').value = 'Search the page.';
  ui.event('shortcut-editor', 'submit');
  await settle();
  assert.deepEqual(ui.commands().at(-1).args, { action: 'save', name: 'A new prompt', prompt: 'Search the page.' });
  assert.equal(ui.node('shortcut-editor').hidden, true);

  const shortcutButton = (index, name) =>
    [...ui.node('workflow-list').querySelectorAll('.workflow')[index].querySelectorAll('button')].find(
      (button) => button.textContent === name,
    );
  shortcutButton(0, 'Edit').click();
  assert.equal(ui.node('shortcut-prompt').value, prompt.prompt);
  ui.node('shortcut-prompt').value = 'Read the whole page.';
  ui.node('shortcut-editor').querySelector('button[type=submit]').focus();
  ui.event('shortcut-editor', 'submit');
  assert.equal(ui.document.activeElement, ui.node('shortcut-name'));
  await settle();
  assert.equal(ui.commands().at(-1).args.shortcutId, prompt.id);

  shortcutButton(1, 'Edit').click();
  assert.equal(ui.node('shortcut-recipe-fields').hidden, false);
  assert.equal(ui.node('shortcut-url').disabled, false);
  assert.equal(ui.node('shortcut-url').value, recipe.origin + recipe.path);
  ui.node('shortcut-steps').value = '{bad json';
  ui.event('shortcut-editor', 'submit');
  await settle();
  assert.match(ui.text('notice-message'), /JSON|property/);
  ui.node('shortcut-steps').value = '[{"action":"navigate","path":"/next"}]';
  ui.event('shortcut-editor', 'submit');
  await settle();
  assert.deepEqual(ui.commands().at(-1).args.recipe.steps, [{ action: 'navigate', path: '/next' }]);

  shortcutButton(2, 'Edit').click();
  assert.equal(ui.node('shortcut-url').disabled, true);
  ui.event('shortcut-editor', 'submit');
  await settle();
  assert.deepEqual(ui.commands().at(-1).args, { action: 'edit', shortcutId: check.id, name: check.name });
  shortcutButton(2, 'Edit').click();
  const editor = ui.node('shortcut-editor');
  assert.equal(editor.parentElement, ui.node('workflow-list').querySelectorAll('.workflow')[2]);
  ui.node('shortcut-name').value = 'Keep editing';
  await ui.refresh(
    panelState({ keys: savedKeys(), workflows: { items: [prompt, recipe, { ...check, minutes: 60 }], running: [] } }),
  );
  assert.equal(editor.parentElement, ui.node('workflow-list').querySelectorAll('.workflow')[2]);
  assert.equal(ui.node('shortcut-name').value, 'Keep editing');
  assert.equal(ui.document.activeElement, ui.node('shortcut-name'));
  ui.click('cancel-shortcut');
  assert.equal(ui.document.activeElement, shortcutButton(2, 'Edit'));
  assert.equal(ui.node('shortcut-editor').hidden, true);

  ui.env.respond = (message) =>
    message.args?.action === 'run' ? { result: { prompt: prompt.prompt } } : ui.defaultReply(message);
  shortcutButton(0, 'Run prompt').click();
  await settle();
  assert.deepEqual(ui.commands().at(-1), { type: 'start-chat', prompt: prompt.prompt, keyId: savedKey.id });
  assert.equal(ui.node('pane-chat').hidden, false);
  assert.equal(ui.node('notice').hidden, true, 'No provider setup notification is shown');
  shortcutButton(0, 'Delete').click();
  await settle();
  assert.deepEqual(ui.commands().at(-1).args, { action: 'delete', shortcutId: prompt.id });
});

test('inactive tab actions are inert and failed reconnects back off', async (t) => {
  const ui = await panel(t);
  for (const name of ['release', 'take-over', 'inspect']) ui.event(name, 'click');
  assert.deepEqual(ui.commands(), []);
  await ui.clock.run(30);
  ui.channels[0].close();
  ui.env.respond = () => undefined;
  await ui.clock.run(30);
  ui.channels[1].close();
  await settle();
  assert.equal(ui.node('companion-status').dataset.state, 'off');
  assert.equal(await ui.clock.run(30), 0);
  ui.env.respond = ui.defaultReply;
  assert.equal(await ui.clock.run(120), 1);
  assert.equal(ui.channels.length, 3);
});

test('Current tab actions follow ownership and handoffs on the open sidebar', async (t) => {
  const ui = await panel(t, { screenshots: true });
  await ui.clock.run(30);
  ui.click('settings-tab');
  const actions = () =>
    [...ui.node('tab-heading').closest('.tab-card').querySelectorAll('.tab-tools button, .ownership button')]
      .filter((button) => !button.hidden)
      .map(({ id }) => id);
  const state = (owner, handoffs = []) => panelState({ active: { ...ownedTab, owner }, handoffs });
  await ui.refresh(state(undefined));
  assert.deepEqual(actions(), ['share']);
  await ui.refresh(state('sidebar'));
  assert.deepEqual(actions(), ['inspect', 'capture', 'attach', 'take-over', 'release']);
  await ui.refresh(state('agent'));
  assert.deepEqual(actions(), ['share', 'attach', 'take-over', 'release']);
  assert.equal(ui.text('share'), 'Transfer to sidebar');
  await ui.refresh(
    state('agent', [
      { id: 'handoff', tabId: ownedTab.id, label: 'Notes agent', reason: 'login', origin: ownedTab.origin },
    ]),
  );
  assert.deepEqual(actions(), ['share', 'attach', 'release']);
  assert.match(ui.text('handoffs'), /Notes agent needs you/);
  await ui.refresh(state(undefined));
  assert.deepEqual(actions(), ['share']);
  assert.equal(ui.text('share'), 'Share with sidebar');
  assert.equal(ui.node('handoffs').hidden, true);
});

test('Chat renders the newest messages when a background refresh drops old entries', async (t) => {
  const ui = await panel(t);
  await ui.clock.run(30);
  const old = { role: 'user', text: 'Old prompt' };
  const current = { role: 'user', text: 'Current prompt' };
  const reply = { role: 'assistant', text: 'Current reply', agent: 'Fixture agent', agentColor: 'amber' };
  const view = (messages) => panelState({ keys: savedKeys(), chat: { messages, running: false } });
  await ui.refresh(view([old, current]));
  assert.equal(ui.node('messages').firstElementChild.textContent, old.text);
  await ui.refresh(view([current, reply]));
  const transcript = [...ui.node('messages').children];
  assert.equal(transcript.length, 2);
  assert.equal(transcript[0].textContent, current.text);
  assert.equal(transcript[1].textContent, reply.agent + reply.text);
  const label = transcript[1].firstElementChild;
  assert.equal(label.dataset.color, 'amber');
  assert.equal(label.firstElementChild.getAttribute('aria-hidden'), 'true');
  assert.equal(label.querySelector('svg use').getAttribute('href'), '../core/panel/icons.svg#agents');
  assert.equal(label.textContent, reply.agent);
  await ui.refresh(view([current, { ...reply, agentColor: 'green' }]));
  assert.equal(ui.node('messages').lastElementChild.firstElementChild.dataset.color, 'green');
  await ui.refresh(view([reply]));
  assert.equal(ui.node('messages').childElementCount, 1);
  assert.equal(ui.node('messages').firstElementChild.textContent, reply.agent + reply.text);
  await ui.refresh(view([{ ...reply, agentColor: undefined }]));
  assert.equal(ui.node('messages').firstElementChild.firstElementChild.dataset.color, 'accent');
});
