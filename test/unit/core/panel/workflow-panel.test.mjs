import assert from 'node:assert/strict';
import test from 'node:test';
import { bindWorkflowPanel } from '../../../../src/core/panel/workflow-panel.js';

test('workflow binding requires a document in its options', () => {
  assert.throws(
    () => bindWorkflowPanel(),
    (error) => error instanceof TypeError && error.message === "Cannot read properties of undefined (reading 'getElementById')",
  );
});

class Element {
  children = [];
  attributes = new Map();
  textContent = '';
  value = '';
  hidden = false;
  disabled = false;
  focused = false;

  constructor(tag) { this.tag = tag; }
  getAttribute(name) { return this.attributes.get(name); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  append(...children) { this.children.push(...children); }
  add(option) { this.append(option); }
  replaceChildren(...children) { this.children = children; }
  focus() { this.focused = true; }

  * descendants() {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  }

  querySelector(tag) {
    return [...this.descendants()].find((child) => child.tag === tag);
  }
}

const elements = [
  'workflow-unavailable', 'record-action', 'save-check', 'schedule-paused',
  'save-workflow', 'replay-form', 'workflow-list', 'cancel-record', 'resume-schedule',
  'new-shortcut', 'cancel-shortcut', 'shortcut-editor', 'shortcut-name', 'shortcut-prompt', 'shortcut-prompt-field',
  'shortcut-recipe-fields', 'shortcut-url', 'shortcut-steps', 'workflow-alerts', 'workflow-name', 'check-form', 'check-name', 'check-phrase',
];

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

function fixture() {
  const nodes = new Map(elements.map((id) => [id, new Element(id)]));
  const node = (id) => nodes.get(id);
  const requests = [];
  const notices = [];
  const confirmations = [];
  const state = { confirm: false, alertRequests: 0 };
  let current;
  const binding = bindWorkflowPanel({
    document: { getElementById: node, createElement: (tag) => new Element(tag) },
    confirm: (message) => {
      confirmations.push(message);
      return state.confirm;
    },
    makeOption: (name, minutes) => Object.assign(new Element('option'), { textContent: name, value: String(minutes) }),
    readForm: (form) => Object.fromEntries([...form.descendants()]
      .filter((child) => child.tag === 'input')
      .map((child) => [child.name, child.value])),
    async send(request, values) {
      requests.push([request, values]);
      if (state.sendError) throw state.sendError;
    },
    notice(error) { notices.push(error); },
    enableAlerts: async () => { state.alertRequests++; },
    button(label, handler) {
      return Object.assign(new Element('button'), { textContent: label, onclick: handler });
    },
    readView: () => current,
  });

  return {
    node, requests, notices, confirmations, state,
    render(view = {}) {
      current = { active, panel, workflows: { items: [recipe, check], running: [] }, ...view };
      binding.render(current);
    },
    card(index) { return node('workflow-list').children[index]; },
  };
}

function action(card, name) {
  const button = [...card.descendants()].find((child) => child.tag === 'button' && child.textContent === name);
  assert.ok(button, `Expected a ${name} button`);
  return button;
}

function submit(form) {
  let cancelled = false;
  form.onsubmit({ preventDefault() { cancelled = true; } });
  assert.equal(cancelled, true);
}

test('workflow controls reflect storage availability, tab ownership, recording, and running work', () => {
  const ui = fixture();
  ui.render({ workflows: undefined });
  assert.equal(ui.node('workflow-unavailable').hidden, false);
  assert.equal(ui.node('record-action').disabled, true);
  assert.equal(ui.node('save-check').disabled, true);
  assert.equal(ui.node('replay-form').hidden, true);
  assert.deepEqual(ui.node('workflow-list').children, []);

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
  assert.equal(ui.node('record-action').textContent, 'Recording · 2 actions');
  assert.equal(ui.node('record-action').disabled, true);
  assert.equal(ui.node('save-workflow').hidden, false);
  assert.equal(action(ui.card(0), 'Run workflow').disabled, true);

  ui.render({ workflows: { items: [recipe, check], running: [check.id] } });
  assert.equal(ui.node('record-action').disabled, true);
  assert.equal(action(ui.card(1), 'Check now').disabled, true);
  assert.equal(ui.card(1).children[2].textContent, 'Running…');

  ui.render();
  assert.equal(ui.node('record-action').textContent, 'Record workflow');
  assert.equal(ui.node('record-action').disabled, false);
  assert.equal(ui.node('save-check').disabled, false);
  assert.equal(ui.node('schedule-paused').hidden, true);
  assert.equal(ui.node('save-workflow').hidden, true);
  assert.equal(action(ui.card(0), 'Run workflow').disabled, false);
});

test('saved items show their scope and scheduled status, and ask before removing a schedule', async () => {
  const ui = fixture();
  ui.render({ workflows: { items: [{ ...recipe, due: true }, { ...check, outcome: { status: 'Phrase found.' } }], running: [] } });
  assert.equal(ui.card(0).querySelector('h2').textContent, recipe.name);
  assert.equal(ui.card(0).children[1].textContent, 'https://fixture.test/start · 1 action');
  assert.equal(ui.card(0).children[2].textContent, 'Scheduled run ready. Open and share the start page to run it.');
  assert.equal(ui.card(1).children[1].textContent, 'https://fixture.test/inventory · Check for “In stock”');
  assert.equal(ui.card(1).children[2].textContent, 'Phrase found.');

  const frequency = ui.card(1).querySelector('select');
  assert.equal(frequency.attributes.get('aria-label'), 'Schedule for Check stock');
  assert.equal(frequency.value, '60');
  assert.deepEqual(frequency.children.map(({ textContent, value }) => [textContent, value]), [
    ['Unscheduled', '0'], ['Hourly', '60'], ['Daily', '1440'], ['Weekly', '10080'],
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

test('typed workflow replay collects fresh values using the original step indexes', async () => {
  const ui = fixture();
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
  assert.deepEqual(ui.requests, []);
  const [first, last] = form.children;
  for (const label of [first, last]) {
    assert.equal(label.tag, 'label');
    const [, input] = label.children;
    assert.equal(input.required, true);
    assert.equal(input.value, '');
    assert.equal(input.maxLength, 2048);
    assert.equal(input.autocomplete, 'off');
  }
  assert.equal(first.children[0].textContent, 'Text for First name');
  assert.equal(last.children[0].textContent, 'Text for Last name');
  assert.equal(first.children[1].focused, true);
  assert.equal(form.children[2].type, 'submit');

  first.children[1].value = 'Unsaved';
  action(form, 'Cancel').onclick();
  assert.equal(form.hidden, true);
  assert.deepEqual(form.children, []);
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
  assert.deepEqual(form.children, []);

  run.onclick();
  ui.render({ workflows: undefined });
  assert.equal(form.hidden, true);
  assert.deepEqual(form.children, []);
});

test('recording forms, schedule resumption, and the alerts control send their requests', async () => {
  const ui = fixture();
  ui.render({ active: { id: 29, owner: panel } });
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

  const alert = ui.node('workflow-alerts');
  assert.equal(alert.textContent, 'Enable alerts');
  await alert.onclick();
  assert.equal(ui.state.alertRequests, 1);
  ui.render({ alerts: true });
  assert.equal(alert.textContent, 'Alerts enabled');
  ui.render({ alerts: false });
  assert.equal(alert.textContent, 'Enable alerts');
});

test('polls preserve the schedule control and failed replays keep their values', async () => {
  const ui = fixture();
  const workflows = { items: [{ ...recipe, steps: [{ action: 'type', label: 'Name' }] }], running: [] };
  ui.render({ workflows });
  const card = ui.card(0);
  ui.render({ workflows: structuredClone(workflows) });
  assert.equal(ui.card(0), card);
  action(card, 'Run workflow').onclick();
  const form = ui.node('replay-form');
  form.children[0].children[1].value = 'Mira';
  ui.render({ workflows, active: { ...active, id: 88 } });
  ui.state.sendError = new Error('Retry');
  submit(form);
  submit(form);
  await Promise.resolve();
  assert.equal(ui.requests.length, 1);
  assert.equal(ui.requests[0][1].tabId, 88);
  assert.equal(form.hidden, false);
  assert.equal(form.children[0].children[1].value, 'Mira');
  ui.state.sendError = undefined;
  submit(form);
  action(card, 'Run workflow').onclick();
  await Promise.resolve();
  assert.equal(form.hidden, false);
});

test('check outcomes use catalogue copy for an absent phrase and a stopped check', () => {
  const ui = fixture();
  const show = (status) => {
    ui.render({ workflows: { items: [{ ...check, outcome: { status } }], running: [] } });
    return ui.card(0).children[2].textContent;
  };
  assert.equal(show('Phrase not found in the first 80,000 page characters.'), 'Phrase not found in the first 80,000 page characters.');
  assert.equal(show('Check stopped. Browser closed.'), 'Check stopped. Browser closed.');
});
