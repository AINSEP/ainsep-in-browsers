import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, panelDom, settle } from '../../../fixtures/panel-dom.mjs';
import { bindWorkflowPanel } from '../../../../src/core/panel/workflow-panel.js';

test('workflow binding requires a document in its options', () => {
  assert.throws(
    () => bindWorkflowPanel(),
    (error) => error instanceof TypeError && error.message === "Cannot read properties of undefined (reading 'getElementById')",
  );
});

const panel = 'panel-fixture';
const active = { id: 17, owner: panel };
const recipe = {
  id: 'recipe', kind: 'recipe', name: 'Open details', origin: 'https://fixture.test', path: '/start',
  steps: [{ action: 'click', label: 'Details' }],
};
const check = {
  id: 'check', kind: 'check', name: 'Check stock', origin: 'https://fixture.test', path: '/inventory',
  phrase: 'In stock', minutes: 60,
};

async function fixture(t) {
  const { document, window, node } = await panelDom(t, 'chrome');
  node('workflow-settings').hidden = false;
  const requests = [];
  const notices = [];
  const confirmations = [];
  const state = { confirm: false };
  let current;
  const binding = bindWorkflowPanel({
    document,
    confirm: (message) => {
      confirmations.push(message);
      return state.confirm;
    },
    makeOption: (name, minutes) => new window.Option(name, String(minutes)),
    readForm: (form) => Object.fromEntries(new window.FormData(form)),
    async send(request, values) {
      requests.push([request, values]);
      if (state.sendError) throw state.sendError;
      return state.pending?.promise;
    },
    notice(error) { notices.push(error); },
    button(label, handler, { className = '' } = {}) {
      return Object.assign(document.createElement('button'), { className, textContent: label, onclick: handler ?? null });
    },
    readView: () => current,
  });

  return {
    node, requests, notices, confirmations, state, document,
    render(view = {}) {
      current = { active, panel, workflows: { items: [recipe, check], running: [] }, ...view };
      binding.render(current);
    },
    card(index) { return node('workflow-list').querySelectorAll('.workflow')[index]; },
  };
}

function action(card, name) {
  const button = [...card.querySelectorAll('button')].find((child) => child.textContent === name);
  assert.ok(button, `Expected a ${name} button`);
  return button;
}

function submit(form) {
  let cancelled = false;
  form.onsubmit({ preventDefault() { cancelled = true; } });
  assert.equal(cancelled, true);
}

test('workflow controls reflect storage availability, tab ownership, recording, and running work', async (t) => {
  const ui = await fixture(t);
  ui.render({ workflows: undefined });
  assert.equal(ui.node('workflow-unavailable').hidden, false);
  assert.equal(ui.node('record-action').disabled, true);
  assert.equal(ui.node('save-check').disabled, true);
  assert.equal(ui.node('replay-form').hidden, true);
  assert.deepEqual(ui.node('workflow-list').querySelectorAll('.workflow').length, 0);

  ui.render({ active: undefined });
  assert.equal(ui.node('workflow-unavailable').hidden, true);
  assert.equal(ui.node('record-action').disabled, true);
  assert.equal(ui.node('save-check').disabled, true);
  assert.equal(action(ui.card(0), 'Run workflow').disabled, true);
  assert.equal(action(ui.card(1), 'Check now').disabled, false);

  ui.render({ active: { id: 22, owner: 'different-panel' } });
  assert.equal(action(ui.card(0), 'Run workflow').disabled, true);

  ui.render({ workflows: { paused: true, items: [recipe, check], recording: { count: 2 }, running: [] } });
  assert.equal(ui.node('schedule-paused').hidden, false);
  assert.equal(ui.node('record-action').textContent.trim(), 'Recording · 2 actions');
  assert.equal(ui.node('record-action').disabled, true);
  assert.equal(ui.node('save-workflow').hidden, false);
  assert.equal(action(ui.card(0), 'Run workflow').disabled, true);

  ui.render({ workflows: { items: [recipe, check], running: [check.id] } });
  assert.equal(ui.node('record-action').disabled, true);
  assert.equal(action(ui.card(1), 'Check now').disabled, true);
  assert.equal(ui.card(1).querySelector('.workflow-status').textContent, 'Running…');

  ui.render();
  assert.equal(ui.node('record-action').textContent.trim(), 'Record workflow');
  assert.equal(ui.node('record-action').disabled, false);
  assert.equal(ui.node('save-check').disabled, false);
  assert.equal(ui.node('schedule-paused').hidden, true);
  assert.equal(ui.node('save-workflow').hidden, true);
  assert.equal(action(ui.card(0), 'Run workflow').disabled, false);
});

test('saved items show their scope and scheduled status, and ask before removing a schedule', async (t) => {
  const ui = await fixture(t);
  ui.render({ workflows: { items: [{ ...recipe, due: true }, { ...check, outcome: { status: 'Phrase found.' } }], running: [] } });
  assert.equal(ui.card(0).querySelector('h3').textContent, recipe.name);
  assert.equal(ui.card(0).children[0].querySelector('p').textContent, 'https://fixture.test/start');
  assert.equal(ui.card(0).querySelector('.workflow-status').textContent, 'Scheduled run ready. Open and share the start page to run it.');
  assert.equal(ui.card(1).children[1].lastElementChild.textContent, 'In stock');
  assert.equal(ui.card(1).querySelector('.workflow-status').textContent, 'Phrase found.');

  const frequency = ui.card(1).querySelector('select');
  assert.equal(frequency.getAttribute('aria-label'), 'Schedule for Check stock');
  assert.equal(frequency.value, '60');
  assert.deepEqual([...frequency.options].map(({ textContent, value }) => [textContent, value]), [
    ['Unscheduled', '0'], ['Hourly', '60'], ['Daily', '1440'], ['Weekly', '10080'], ['Custom', 'custom'],
  ]);
  frequency.value = '0';
  await frequency.onchange();
  await action(ui.card(1), 'Check now').onclick();
  await action(ui.card(0), 'Run workflow').onclick();
  action(ui.card(1), 'Delete').onclick();
  assert.equal(ui.requests.length, 3);
  ui.state.confirm = true;
  action(ui.card(1), 'Delete').onclick();
  assert.deepEqual(ui.confirmations, [
    'Delete “Check stock” and its schedule?', 'Delete “Check stock” and its schedule?',
  ]);
  assert.deepEqual(ui.requests, [
    ['workflow-schedule', { workflowId: check.id, minutes: 0 }],
    ['workflow-check', { workflowId: check.id }],
    ['workflow-run', { workflowId: recipe.id, tabId: active.id }],
    ['workflow-remove', { workflowId: check.id }],
  ]);
});

test('typed workflow replay collects fresh values using the original step indexes', async (t) => {
  const ui = await fixture(t);
  const withTyping = { ...recipe, steps: [
    { action: 'type', label: 'First name' },
    ...recipe.steps,
    { action: 'type', label: 'Last name' },
  ] };
  ui.render({ workflows: { items: [withTyping], running: [] } });
  const run = action(ui.card(0), 'Run workflow');
  const form = ui.node('replay-form');
  run.onclick();
  assert.equal(form.hidden, false);
  assert.equal(form.parentElement, ui.card(0));
  assert.equal(run.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(ui.requests, []);
  const [first, last] = form.children;
  for (const label of [first, last]) {
    assert.equal(label.localName, 'label');
    const [, input] = label.children;
    assert.equal(input.required, true);
    assert.equal(input.value, '');
    assert.equal(input.maxLength, undefined, 'replay text has no length cap');
    assert.equal(input.autocomplete, 'off');
  }
  assert.equal(first.children[0].textContent, 'Text for First name');
  assert.equal(last.children[0].textContent, 'Text for Last name');
  assert.equal(ui.document.activeElement, first.children[1]);
  assert.equal(form.querySelector('[type=submit]').type, 'submit');

  first.children[1].value = 'Unsaved';
  action(form, 'Cancel').onclick();
  assert.equal(ui.document.activeElement, run);
  assert.equal(run.getAttribute('aria-expanded'), 'false');
  assert.equal(form.hidden, true);
  assert.deepEqual(form.childElementCount, 0);
  assert.deepEqual(ui.requests, []);

  run.onclick();
  assert.equal(form.children[0].children[1].value, '');
  form.children[0].children[1].value = 'Mira';
  form.children[1].children[1].value = 'Shah';
  submit(form);
  await Promise.resolve();
  assert.deepEqual(ui.requests, [
    ['workflow-run', { workflowId: recipe.id, tabId: active.id, values: { 0: 'Mira', 2: 'Shah' } }],
  ]);
  assert.equal(form.hidden, true);
  assert.deepEqual(form.childElementCount, 0);

  run.onclick();
  ui.render({ workflows: undefined });
  assert.equal(form.hidden, false);
  assert.equal(form.querySelector('[type=submit]').disabled, true);
  ui.render({ workflows: { items: [], running: [] } });
  assert.equal(form.hidden, true);
});

test('recording forms and schedule resumption send their requests', async (t) => {
  const ui = await fixture(t);
  ui.render({ active: { id: 29, owner: panel }, workflows: { items: [], running: [], recording: { count: 2 } } });
  await ui.node('record-action').onclick();
  await ui.node('cancel-record').onclick();
  await ui.node('resume-schedule').onclick();
  ui.node('workflow-name').value = 'Open a page';
  submit(ui.node('save-workflow'));
  ui.node('check-name').value = 'Daily inventory';
  ui.node('check-phrase').value = 'New shipment';
  submit(ui.node('check-form'));
  assert.deepEqual(ui.requests, [
    ['workflow-record', { tabId: 29 }],
    ['workflow-cancel', {}],
    ['workflow-resume', {}],
    ['workflow-save', { name: 'Open a page' }],
    ['workflow-check-create', { tabId: 29, name: 'Daily inventory', phrase: 'New shipment' }],
  ]);
  await Promise.resolve();
  assert.deepEqual(ui.notices, Array(5).fill(undefined));

  ui.state.sendError = new Error('Workflow storage unavailable');
  await ui.node('resume-schedule').onclick();
  assert.equal(ui.notices.at(-1), ui.state.sendError);


});

test('polls preserve the schedule control and failed replays keep their values', async (t) => {
  const ui = await fixture(t);
  const workflows = { items: [{ ...recipe, steps: [{ action: 'type', label: 'Name' }] }], running: [] };
  ui.render({ workflows });
  const card = ui.card(0);
  ui.render({ workflows: structuredClone(workflows) });
  assert.equal(ui.card(0), card);
  action(card, 'Run workflow').onclick();
  const form = ui.node('replay-form');
  form.children[0].children[1].value = 'Mira';
  ui.render({ workflows, active: { ...active, id: 88 } });
  assert.equal(form.parentElement, ui.card(0));
  assert.equal(ui.document.activeElement, form.querySelector('input'));
  ui.state.sendError = new Error('Retry');
  submit(form);
  submit(form);
  await settle();
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0][1].tabId, 88);
  assert.equal(form.hidden, false);
  assert.equal(form.children[0].children[1].value, 'Mira');
  ui.state.sendError = undefined;
  ui.state.pending = deferred();
  submit(form);
  assert.equal(ui.requests.length, 2);
  action(ui.card(0), 'Run workflow').onclick();
  assert.equal(form.hidden, true, 'a second press collapses the draft');
  action(ui.card(0), 'Run workflow').onclick();
  ui.state.pending.resolve();
  await settle();
  assert.equal(form.hidden, false, 'a response for a closed draft cannot close a newer one');
});

test('check outcomes use catalogue copy for an absent phrase and a stopped check', async (t) => {
  const ui = await fixture(t);
  const show = (status) => {
    ui.render({ workflows: { items: [{ ...check, outcome: { status } }], running: [] } });
    return ui.card(0).querySelector('.workflow-status').textContent;
  };
  assert.equal(show('Phrase not found.'), 'Phrase not found.');
  assert.equal(show('Phrase not found in the first 80,000 page characters.'), 'Phrase not found.');
  assert.equal(show('Check stopped. Browser closed.'), 'Check stopped. Browser closed.');
});

test('stored workflow messages translate the result and preserve plural forms and older status text', async (t) => {
  const ui = await fixture(t);
  const status = (outcome) => {
    ui.render({ workflows: { items: [{ ...recipe, outcome }], running: [] } });
    return ui.card(0).querySelector('.workflow-status').textContent;
  };
  assert.equal(status({ copy: { key: 'workflowCompletedSteps', values: { count: 1 } } }), 'Completed 1 step.');
  assert.equal(status({ copy: { key: 'workflowCompletedSteps', values: { count: 4 } } }), 'Completed 4 steps.');
  assert.equal(status({ copy: { key: 'workflowStoppedSteps', values: { count: 1, message: 'Browser closed.' } } }), 'Stopped after 1 step. Browser closed.');
  assert.equal(status({ status: 'Completed 2 steps.' }), 'Completed 2 steps.');
  ui.render({ workflows: { items: [{ ...check, outcome: { copy: { key: 'phraseFound' }, matched: true } }], running: [] } });
  assert.equal(ui.card(0).querySelector('.workflow-status').textContent, 'Phrase found.');
  assert.ok(ui.card(0).querySelector('.check-found svg'));
});

test('an inline editor returns focus when its item disappears during a refresh', async (t) => {
  const ui = await fixture(t);
  ui.render();
  action(ui.card(0), 'Edit').onclick();
  assert.equal(ui.document.activeElement, ui.node('shortcut-name'));
  ui.render({ workflows: { items: [check], running: [] } });
  assert.equal(ui.node('shortcut-editor').hidden, true);
  assert.equal(ui.document.activeElement, ui.node('new-shortcut'));
});

test('a replay draft survives running work, another tab, recording, and unavailable workflow state', async (t) => {
  const ui = await fixture(t);
  const typed = { ...recipe, steps: [{ action: 'type', label: 'Name' }] };
  const workflows = { items: [typed], running: [] };
  ui.render({ workflows });
  action(ui.card(0), 'Run workflow').onclick();
  const form = ui.node('replay-form');
  const input = form.querySelector('input');
  const run = form.querySelector('[type=submit]');
  input.value = 'Keep this text';
  const blocked = [
    { workflows: { ...workflows, running: [typed.id] } },
    { workflows, active: { id: 29, owner: 'another' } },
    { workflows: { ...workflows, recording: { count: 2 } } },
    { workflows: undefined },
  ];
  for (const view of blocked) {
    ui.render(view);
    assert.equal(run.disabled, true);
    submit(form);
    ui.render({ workflows });
    assert.equal(run.disabled, false);
  }
  assert.equal(ui.requests.length, 0);

  ui.state.pending = deferred();
  submit(form);
  for (const view of [...blocked, { workflows }]) {
    ui.render(view);
    assert.equal(form.hidden, false);
    assert.equal(form.querySelector('input'), input);
    assert.equal(input.value, 'Keep this text');
    assert.equal(run.disabled, true);
    submit(form);
  }
  assert.equal(ui.requests.length, 1);
  const error = new Error('The run failed.');
  ui.state.pending.reject(error);
  await settle();
  assert.equal(ui.notices.at(-1), error);
  assert.equal(run.disabled, false);
  assert.equal(input.value, 'Keep this text');
  assert.equal(form.parentElement, ui.card(0));
  ui.state.pending = undefined;
  submit(form);
  await settle();
  assert.equal(form.hidden, true);
});

test('an edit survives an unavailable snapshot and toggles closed without stealing focus', async (t) => {
  const ui = await fixture(t);
  ui.render();
  action(ui.card(0), 'Edit').onclick();
  const editor = ui.node('shortcut-editor');
  const name = ui.node('shortcut-name');
  name.value = 'Draft name';
  ui.render({ workflows: undefined });
  assert.equal(editor.hidden, false);
  assert.equal(name.value, 'Draft name');
  ui.render();
  assert.equal(editor.parentElement, ui.card(0));
  assert.equal(name.value, 'Draft name');
  assert.equal(ui.document.activeElement, name);
  const trigger = action(ui.card(0), 'Edit');
  trigger.focus();
  trigger.onclick();
  assert.equal(editor.hidden, true);
  assert.equal(ui.document.activeElement, trigger);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.onclick();
  const elsewhere = ui.node('workflows-back');
  elsewhere.focus();
  ui.render({ workflows: { items: [], running: [] } });
  assert.equal(editor.hidden, true);
  assert.equal(ui.document.activeElement, elsewhere);
});

test('workflow rebuilds restore matching controls and use Save a prompt if an item disappears', async (t) => {
  const ui = await fixture(t);
  ui.render();
  const select = ui.card(1).querySelector('select');
  select.focus();
  select.value = '1440';
  await select.onchange();
  const daily = { ...check, minutes: 1440 };
  ui.render({ workflows: { items: [recipe, daily], running: [] } });
  assert.equal(ui.document.activeElement, ui.card(1).querySelector('select'));
  action(ui.card(1), 'Check now').focus();
  await action(ui.card(1), 'Check now').onclick();
  const result = { ...daily, outcome: { status: 'Phrase found.' } };
  ui.render({ workflows: { items: [recipe, result], running: [] } });
  assert.equal(ui.document.activeElement, action(ui.card(1), 'Check now'));
  ui.render({ workflows: { items: [recipe], running: [] } });
  assert.equal(ui.document.activeElement, ui.node('new-shortcut'));
  ui.render({ workflows: { items: [], running: [] } });
  assert.equal(ui.document.activeElement, ui.node('new-shortcut'));
});

test('deleting a saved prompt never focuses Delete on the next prompt', async (t) => {
  const ui = await fixture(t);
  const prompt = { id: 'first', kind: 'prompt', name: 'First', prompt: 'Read first.' };
  const next = { ...prompt, id: 'next', name: 'Next' };
  ui.render({ workflows: { items: [prompt, next], running: [] } });
  const remove = action(ui.card(0), 'Delete');
  remove.focus();
  await remove.onclick();
  assert.deepEqual(ui.requests, [['call', {
    name: 'browser_shortcuts', args: { action: 'delete', shortcutId: prompt.id },
  }]]);
  ui.render({ workflows: { items: [next], running: [] } });
  assert.equal(ui.document.activeElement, ui.node('new-shortcut'));
  assert.notEqual(ui.document.activeElement, action(ui.card(0), 'Delete'));
});

test('Check now and Run regain focus after work ends unless the user moves it', async (t) => {
  const ui = await fixture(t);
  for (const [item, label] of [[check, 'Check now'], [recipe, 'Run workflow']]) {
    const render = (running) => ui.render({ workflows: { items: [item], running } });
    render([]);
    action(ui.card(0), label).focus();
    render([item.id]);
    assert.equal(ui.document.activeElement, action(ui.card(0), 'Edit'));
    render([]);
    assert.equal(ui.document.activeElement, action(ui.card(0), label));

    render([item.id]);
    ui.node('workflows-back').focus();
    if (item === recipe) action(ui.card(0), 'Edit').focus();
    render([]);
    assert.equal(ui.document.activeElement, item === recipe ? action(ui.card(0), 'Edit') : ui.node('workflows-back'));
  }
});

test('workflow focus returns when a failed refresh recovers', async (t) => {
  const ui = await fixture(t);
  ui.render();
  const run = action(ui.card(0), 'Run workflow');
  run.focus();
  ui.render({ workflows: undefined });
  assert.equal(ui.document.activeElement, ui.node('new-shortcut'));
  ui.render();
  assert.equal(ui.document.activeElement, action(ui.card(0), 'Run workflow'));
});

test('a disabled replay submission and a successful replay keep focus on their own card', async (t) => {
  const ui = await fixture(t);
  const item = { ...recipe, steps: [{ action: 'type', label: 'Name' }] };
  const render = (running) => ui.render({ workflows: { items: [item], running } });
  render([]);
  action(ui.card(0), 'Run workflow').onclick();
  const form = ui.node('replay-form');
  const run = form.querySelector('button[type=submit]');
  run.focus();
  render([item.id]);
  assert.equal(run.disabled, true);
  assert.equal(ui.document.activeElement, action(ui.card(0), 'Edit'));
  render([]);
  run.focus();
  submit(form);
  render([item.id]);
  await settle();
  assert.equal(form.hidden, true);
  assert.equal(ui.document.activeElement, action(ui.card(0), 'Edit'));
});

test('saving an edit focuses its rebuilt Edit button in either response order', async (t) => {
  const ui = await fixture(t);
  for (const refreshFirst of [true, false]) {
    ui.render();
    action(ui.card(0), 'Edit').onclick();
    const editor = ui.node('shortcut-editor');
    const name = ui.node('shortcut-name');
    name.value = 'Updated workflow';
    editor.querySelector('button[type=submit]').focus();
    ui.state.pending = deferred();
    submit(editor);
    const refresh = () => ui.render({
      workflows: { items: [{ ...recipe, name: name.value }, check], running: [] },
    });
    if (refreshFirst) {
      refresh();
      assert.equal(ui.document.activeElement, name);
    }
    ui.state.pending.resolve();
    await settle();
    if (!refreshFirst) refresh();
    assert.equal(editor.hidden, true);
    assert.equal(ui.document.activeElement, action(ui.card(0), 'Edit'));
  }
});

test('a rejected schedule restores the last saved value without overwriting a newer selection', async (t) => {
  const ui = await fixture(t);
  ui.render();
  const select = ui.card(1).querySelector('select');
  select.value = '1440';
  ui.state.sendError = new Error('Schedule denied.');
  await select.onchange();
  assert.equal(select.value, '60');
  assert.equal(ui.notices.at(-1), ui.state.sendError);
  ui.state.sendError = undefined;

  const daily = deferred();
  ui.state.pending = daily;
  select.value = '1440';
  const first = select.onchange();
  const weekly = deferred();
  ui.state.pending = weekly;
  select.value = '10080';
  const second = select.onchange();
  daily.reject(new Error('Daily schedule denied.'));
  await first;
  assert.equal(select.value, '10080');
  weekly.resolve();
  await second;
});

test('pending saves send only once and a successful check save clears the form', async (t) => {
  const ui = await fixture(t);
  ui.render({ workflows: { items: [check], running: [], recording: { count: 2 } } });
  ui.node('new-check').open = true;
  for (const [id, name, command] of [
    ['check-form', 'check-name', 'workflow-check-create'],
    ['save-workflow', 'workflow-name', 'workflow-save'],
  ]) {
    const form = ui.node(id);
    const input = ui.node(name);
    input.value = 'Keep editing';
    ui.node('check-phrase').value = 'Find this';
    const submitButton = form.querySelector('[type=submit]');
    ui.state.pending = deferred();
    submitButton.focus();
    submit(form);
    assert.equal(ui.document.activeElement, input);
    submit(form);
    assert.equal(submitButton.disabled, true);
    assert.equal(ui.requests.filter(([type]) => type === command).length, 1);
    ui.state.pending.resolve();
    await settle();
    assert.equal(submitButton.disabled, false);
    if (id === 'check-form') {
      assert.equal(input.value, '');
      assert.equal(ui.node('check-phrase').value, '');
    }
  }
});

test('a schedule can run at any number of minutes, and an emptied field changes nothing', async (t) => {
  const ui = await fixture(t);
  ui.render({ workflows: { items: [{ ...check, minutes: 15 }], running: [] } });
  const card = ui.card(0);
  const [frequency, interval] = [card.querySelector('select'), card.querySelector('input[type="number"]')];
  assert.equal(interval.getAttribute('aria-label'), 'Minutes between runs of Check stock');
  assert.deepEqual([frequency.value, interval.value, interval.hidden], ['custom', '15', false]);

  frequency.value = '60';
  await frequency.onchange();
  assert.equal(interval.hidden, true);
  frequency.value = 'custom';
  await frequency.onchange();
  assert.equal(interval.hidden, false);
  interval.value = '';
  await interval.onchange();
  assert.equal(ui.requests.length, 1);
  interval.value = '5';
  await interval.onchange();
  assert.deepEqual(ui.requests.at(-1), ['workflow-schedule', { workflowId: check.id, minutes: 5 }]);

  ui.state.sendError = new Error('Schedule denied.');
  interval.value = '7';
  await interval.onchange();
  assert.deepEqual([frequency.value, interval.value], ['custom', '5']);
});
