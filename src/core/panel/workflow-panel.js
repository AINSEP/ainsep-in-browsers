import { checkMessage } from '../sidebar-check-copy.js';
import { panelLanguage, setPanelText, t } from './panel-copy.js';
import { localizedStatus } from './panel-status-copy.js';
import { bindShortcutEditor } from './shortcut-editor.js';

// The same minute intervals back the persisted workflow schedules.
const frequencies = [[0, 'scheduleUnscheduled'], [60, 'scheduleHourly'], [1440, 'scheduleDaily'], [10080, 'scheduleWeekly']];

/**
 * @typedef {object} WorkflowPanelOptions
 * @property {Document} [document]
 * @property {(name: string, value: number) => HTMLOptionElement} [makeOption]
 * @property {(form: HTMLFormElement) => Record<string, FormDataEntryValue>} [readForm]
 * @property {(message: string) => boolean} [confirm]
 * @property {(type: string, fields?: object) => Promise<unknown>} [send]
 * @property {(error?: string | Error) => void} [notice]
 * @property {() => Promise<unknown>} [enableAlerts] Turns desktop alerts on.
 * @property {(label: string, handler: (event: MouseEvent) => void, options?: { className?: string, icon?: string }) => HTMLButtonElement} [button]
 * @property {(prompt: string) => void} [runPrompt]
 * @property {() => {active?: {id: number, owner?: string}}} [readView]
 */

function renderRecordingControls($, { workflows, active, running, recording }) {
  const canRecord = Boolean(workflows && active?.owner);
  /** @type {HTMLButtonElement} */ ($('record-action')).disabled = !canRecord || Boolean(recording) || running.length > 0;
  /** @type {HTMLButtonElement} */ ($('save-check')).disabled = !canRecord;
  $('save-workflow').hidden = !recording;
  setPanelText($('record-action'), recording ? 'recordingActions' : 'recordWorkflow', { count: recording?.count });
}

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
    setPanelText($('workflow-alerts'), alerts ? 'alertsEnabled' : 'enableAlerts');
    /** @type {HTMLButtonElement} */ ($('workflow-alerts')).disabled = alerts === true;
    const { paused, items, running, recording } = workflows ?? { items: [], running: [] };
    $('workflow-unavailable').hidden = Boolean(workflows);
    $('schedule-paused').hidden = !paused;
    renderRecordingControls($, { workflows, active, running, recording });
    if (!workflows) resetForm();
    const key = JSON.stringify([panelLanguage(), identity(active), panel, workflows]);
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

function workflowCard({ document, makeOption, button, dispatch, run, confirm, edit }, { active, panel, running, recording }, item) {
  const card = document.createElement('article');
  card.className = 'workflow';
  const header = document.createElement('header');
  const title = document.createElement('h2');
  title.textContent = item.name;
  const frequency = document.createElement('select');
  frequency.setAttribute('aria-label', t('scheduleFor', { name: item.name }));
  for (const [minutes, name] of frequencies) frequency.add(makeOption(t(name), minutes));
  frequency.value = String(item.minutes ?? 0);
  frequency.onchange = () => dispatch('workflow-schedule', { workflowId: item.id, minutes: Number(frequency.value) });
  header.append(title, frequency);
  const description = document.createElement('p');
  description.className = 'secondary';
  const source = item.kind === 'recipe'
    ? t('workflowActions', { count: item.steps.length })
    : t('checkForPhrase', { phrase: item.phrase });
  description.textContent = t('workflowSource', { page: item.origin + item.path, description: source });
  const status = document.createElement('p');
  status.className = 'secondary';
  status.textContent = workflowStatus(item, running);
  const actions = document.createElement('div');
  actions.className = 'actions';
  const activate = button(t(item.kind === 'recipe' ? 'runWorkflow' : 'checkNow'), () => run(item), { className: 'primary', icon: item.kind === 'recipe' ? 'play' : 'refresh' });
  activate.disabled = running.includes(item.id) || (item.kind === 'recipe' && (active?.owner !== panel || !!recording));
  actions.append(activate, button(t('edit'), () => edit(item), { icon: 'edit' }), button(t('delete'), () => {
    if (confirm(t('deleteWorkflowConfirm', { name: item.name }))) dispatch('workflow-remove', { workflowId: item.id });
  }, { icon: 'trash' }));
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
  if (runPrompt) actions.append(button(t('runPrompt'), invoke, { className: 'primary', icon: 'play' }));
  actions.append(
    button(t('edit'), () => edit(item), { icon: 'edit' }),
    button(t('delete'), () => dispatch('call', { name: 'browser_shortcuts', args: { action: 'delete', shortcutId: item.id } }), { icon: 'trash' }),
  );
  card.append(title, actions);
  return card;
}

function workflowStatus(item, running) {
  if (running.includes(item.id)) return t('workflowRunning');
  if (item.due) return t('workflowReady');
  const status = item.outcome?.status ?? '';
  if (status === 'Phrase found.' || status === 'Phrase not found in the first 80,000 page characters.') {
    const message = checkMessage(status === 'Phrase found.');
    return t(message.key, message.values);
  }
  const prefix = 'Check stopped. ';
  if (status.startsWith(prefix)) return t('checkStopped', { message: localizedStatus(status.slice(prefix.length)) });
  return localizedStatus(status);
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
      const title = document.createElement('span');
      setPanelText(title, 'workflowReplayField', { label: step.label });
      label.append(title);
      const input = document.createElement('input');
      input.name = String(index);
      input.required = true;
      input.maxLength = 2048;
      input.autocomplete = 'off';
      label.append(input);
      form.append(label);
    }
    const submit = button(t('runWorkflow'), undefined, { className: 'primary', icon: 'play' });
    submit.type = 'submit';
    const cancel = button(t('cancel'), resetForm);
    setPanelText(submit, 'runWorkflow');
    setPanelText(cancel, 'cancel');
    form.append(submit, cancel);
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
