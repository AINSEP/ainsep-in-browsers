import { bindShortcutEditor } from './shortcut-editor.js';

const frequencies = [[0, 'Unscheduled'], [60, 'Hourly'], [1440, 'Daily'], [10080, 'Weekly']];

/**
 * @typedef {object} WorkflowPanelOptions
 * @property {Document} [document]
 * @property {(name: string, value: number) => HTMLOptionElement} [makeOption]
 * @property {(form: HTMLFormElement) => Record<string, FormDataEntryValue>} [readForm]
 * @property {(message: string) => boolean} [confirm]
 * @property {(type: string, fields?: object) => Promise<unknown>} [send]
 * @property {(error?: string | Error) => void} [notice]
 * @property {() => Promise<unknown>} [enableAlerts] Asks the browser to allow desktop alerts.
 * @property {(label: string, handler: (event: MouseEvent) => void, className?: string) => HTMLButtonElement} [button]
 * @property {(prompt: string) => void} [runPrompt]
 * @property {() => {active?: {id: number, owner?: string}}} [readView]
 */

export function bindWorkflowPanel(/** @type {WorkflowPanelOptions} */ { document, makeOption, readForm, confirm, send, notice, enableAlerts, button, readView, runPrompt } = {}) {
  const $ = (id) => document.getElementById(id);
  const dispatch = (request, values = {}) => send(request, values).then(() => notice()).catch(notice);
  const resetForm = () => {
    $('replay-form').replaceChildren();
    $('replay-form').hidden = true;
  };

  const edit = bindShortcutEditor({ $, readForm, send, notice });
  const run = bindReplayForm({ document, $, readForm, readView, button, resetForm, dispatch, send, notice });

  const identity = (active) => [active?.id, active?.owner];
  let previous;
  function render({ active, panel, workflows, alerts }) {
    $('workflow-alerts').textContent = alertsLabel(alerts);
    const { paused, items, running, recording } = workflows ?? { items: [], running: [] };
    $('workflow-unavailable').hidden = Boolean(workflows);
    /** @type {HTMLButtonElement} */ ($('record-action')).disabled = !workflows || !active?.owner || !!recording || !!running.length;
    /** @type {HTMLButtonElement} */ ($('save-check')).disabled = !workflows || !active?.owner;
    $('schedule-paused').hidden = !paused;
    $('save-workflow').hidden = !recording;
    if (!workflows) resetForm();
    $('record-action').textContent = recording ? `Recording · ${recording.count} actions` : 'Record workflow';
    const key = JSON.stringify([identity(active), panel, workflows]);
    if (previous === key) return;
    previous = key;
    const ui = { document, makeOption, button, dispatch, run, confirm, edit };
    const card = (item) => item.kind === 'prompt'
      ? promptCard({ ...ui, send, notice, runPrompt }, item)
      : workflowCard(ui, { active, panel, running, recording }, item);
    $('workflow-list').replaceChildren(...items.map(card));
  }

  bindWorkflowControls({ $, dispatch, enableAlerts, readView });
  return { render };
}

const alertsLabel = (enabled) => (enabled ? 'Alerts enabled' : 'Enable alerts');

function workflowCard({ document, makeOption, button, dispatch, run, confirm, edit }, { active, panel, running, recording }, item) {
  const card = document.createElement('article');
  card.className = 'workflow';
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = item.name;
  const frequency = document.createElement('select');
  frequency.setAttribute('aria-label', `Schedule for ${item.name}`);
  for (const [minutes, name] of frequencies) frequency.add(makeOption(name, minutes));
  frequency.value = String(item.minutes ?? 0);
  frequency.onchange = () => dispatch('workflow-schedule', { workflowId: item.id, minutes: Number(frequency.value) });
  header.append(title, frequency);
  const description = document.createElement('p');
  description.className = 'secondary';
  description.textContent = `${item.origin}${item.path} · ${item.kind === 'recipe' ? `${item.steps.length} actions` : `Check for “${item.phrase}”`}`;
  const status = document.createElement('p');
  status.className = 'secondary';
  status.textContent = workflowStatus(item, running);
  const actions = document.createElement('div');
  actions.className = 'actions';
  const activate = button(item.kind === 'recipe' ? 'Run workflow' : 'Check now', () => run(item), 'primary');
  activate.disabled = running.includes(item.id) || (item.kind === 'recipe' && (active?.owner !== panel || !!recording));
  actions.append(activate, button('Edit', () => edit(item)), button('Delete', () => {
    if (confirm(`Delete “${item.name}” and its schedule?`)) dispatch('workflow-remove', { workflowId: item.id });
  }));
  card.append(header, description, status, actions);
  return card;
}

function promptCard({ document, button, edit, send, notice, runPrompt, dispatch }, item) {
  const card = document.createElement('article');
  card.className = 'workflow';
  const title = document.createElement('h2');
  title.textContent = item.name;
  const actions = document.createElement('div');
  actions.className = 'actions';
  const invoke = () => send('call', {
    name: 'browser_shortcuts', args: { action: 'run', shortcutId: item.id },
  }).then(({ prompt }) => runPrompt(prompt)).catch(notice);
  if (runPrompt) actions.append(button('Run prompt', invoke, 'primary'));
  actions.append(
    button('Edit', () => edit(item)),
    button('Delete', () => dispatch('call', { name: 'browser_shortcuts', args: { action: 'delete', shortcutId: item.id } })),
  );
  card.append(title, actions);
  return card;
}

function workflowStatus(item, running) {
  if (running.includes(item.id)) return 'Running…';
  if (item.due) return 'Scheduled run ready. Open and share the start page to run it.';
  return item.outcome?.status ?? '';
}

function bindWorkflowControls({ $, dispatch, enableAlerts, readView }) {
  $('record-action').onclick = () => dispatch('workflow-record', { tabId: readView().active?.id });
  $('cancel-record').onclick = () => dispatch('workflow-cancel');
  $('resume-schedule').onclick = () => dispatch('workflow-resume');
  $('workflow-alerts').onclick = enableAlerts;
  $('save-workflow').onsubmit = (event) => {
    event.preventDefault();
    dispatch('workflow-save', { name: $('workflow-name').value });
  };
  $('check-form').onsubmit = (event) => {
    event.preventDefault();
    dispatch('workflow-check-create', { tabId: readView().active?.id, name: $('check-name').value, phrase: $('check-phrase').value });
  };
}

function bindReplayForm({ document, $, readForm, readView, button, resetForm, dispatch, send, notice }) {
  return function run(item) {
    if (item.kind === 'check') return dispatch('workflow-check', { workflowId: item.id });
    const tabId = readView().active?.id;
    const inputs = item.steps.flatMap((step, index) => step.action === 'type' ? [{ step, index }] : []);
    if (!inputs.length) return dispatch('workflow-run', { workflowId: item.id, tabId });
    const form = $('replay-form');
    form.replaceChildren();
    for (const { step, index } of inputs) {
      const label = document.createElement('label');
      label.textContent = `Text for ${step.label}`;
      const input = document.createElement('input');
      input.name = String(index);
      input.required = true;
      input.maxLength = 2048;
      input.autocomplete = 'off';
      label.append(input);
      form.append(label);
    }
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.className = 'primary';
    submit.textContent = 'Run workflow';
    form.append(submit, button('Cancel', resetForm));
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        await send('workflow-run', { workflowId: item.id, tabId: readView().active?.id, values: readForm(form) });
        if (form.querySelector('input') === first) resetForm();
        notice();
      } catch (error) {
        notice(error);
      } finally {
        submit.disabled = false;
      }
    };
    const first = form.querySelector('input');
    form.hidden = false;
    first?.focus();
  };
}
