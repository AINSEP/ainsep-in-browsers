import { checkMessage } from '../sidebar-check-copy.js';
import { panelLanguage, setPanelText, t } from './panel-copy.js';
import { localizedStatus } from './panel-status-copy.js';
import { prependIcon } from './panel-icons.js';
import { bindInlineEditor, bindShortcutEditor } from './shortcut-editor.js';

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

export function bindWorkflowPanel(/** @type {WorkflowPanelOptions} */ { document, makeOption, readForm, confirm, send, notice, button, readView, runPrompt } = {}) {
  const $ = (id) => document.getElementById(id);
  const dispatch = (request, values = {}) => send(request, values).then(() => notice()).catch(notice);
  const toggle = $('new-shortcut');
  const editor = bindInlineEditor($('shortcut-editor'), toggle);
  const replay = bindInlineEditor($('replay-form'), toggle);
  const resetForm = () => {
    replay.close();
    $('replay-form').replaceChildren();
  };
  const edit = bindShortcutEditor({ $, readForm, send, notice, inline: editor });
  const run = bindReplayForm({ document, $, readForm, readView, button, replay, resetForm, dispatch, send, notice });

  const identity = (active) => [active?.id, active?.owner];
  let previous;
  function render({ active, panel, workflows }) {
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
    const cards = new Map(items.map((item) => [item.id, card(item)]));
    const list = $('workflow-list');
    const focused = document.activeElement;
    const keepFocus = list.contains(focused);
    editor.refresh((id) => cards.get(id)?.querySelector('.edit-workflow'));
    replay.refresh((id) => cards.get(id)?.querySelector('.run-workflow'));
    renderWorkflowGroups($, items, cards);
    if (keepFocus && focused instanceof document.defaultView.HTMLElement && focused.isConnected && !focused.closest('[hidden]')) {
      focused.focus();
    }
  }

  bindWorkflowControls({ $, dispatch, readView });
  return { render };
}

function renderWorkflowGroups($, items, cards) {
  const checks = [];
  const shortcuts = [];
  for (const item of items) (item.kind === 'check' ? checks : shortcuts).push(cards.get(item.id));
  $('saved-shortcut-list').replaceChildren(...shortcuts);
  $('saved-check-list').replaceChildren(...checks);
  $('page-check-heading').hidden = !checks.length;
  setPanelText($('page-check-count'), 'savedChecks', { count: checks.length });
}

function scheduleField({ document, makeOption, dispatch }, item) {
  const label = document.createElement('label');
  label.className = 'schedule-field';
  const title = document.createElement('span');
  setPanelText(title, 'schedule');
  const frequency = document.createElement('select');
  frequency.setAttribute('aria-label', t('scheduleFor', { name: item.name }));
  for (const [minutes, name] of frequencies) frequency.add(makeOption(t(name), minutes));
  frequency.value = String(item.minutes ?? 0);
  frequency.onchange = () => dispatch('workflow-schedule', { workflowId: item.id, minutes: Number(frequency.value) });
  label.append(title, frequency);
  return label;
}

function itemDetails(document, item) {
  const header = document.createElement('header');
  const title = document.createElement('h3');
  title.textContent = item.name;
  const source = document.createElement('p');
  source.className = 'secondary';
  source.textContent = item.origin + item.path;
  const avatar = document.createElement('span');
  avatar.className = 'tab-avatar';
  prependIcon(avatar, item.kind === 'recipe' ? 'flow' : 'tab');
  const copy = document.createElement('div');
  copy.append(title, source);
  header.append(avatar, copy);

  const description = document.createElement('p');
  description.className = 'workflow-detail';
  if (item.kind === 'recipe') setPanelText(description, 'workflowActions', { count: item.steps.length });
  else {
    const label = document.createElement('span');
    label.className = 'secondary';
    setPanelText(label, 'textToLookFor');
    const phrase = document.createElement('span');
    phrase.textContent = item.phrase;
    description.append(label, phrase);
  }
  return [header, description];
}

function editorTrigger(trigger, id, opens) {
  trigger.setAttribute('aria-controls', id);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.onclick = () => opens(trigger);
  return trigger;
}

function editTrigger({ button, edit }, item) {
  const trigger = button(t('edit'), undefined, { className: 'edit-workflow', icon: 'edit' });
  return editorTrigger(trigger, 'shortcut-editor', (target) => edit(item, target));
}

function statusLine(document, item, running) {
  const status = document.createElement('p');
  status.className = 'secondary workflow-status';
  status.textContent = workflowStatus(item, running);
  status.hidden = !status.textContent;
  if (item.outcome?.status === 'Phrase found.' && !running.includes(item.id) && !item.due) {
    status.classList.add('check-found');
    prependIcon(status, 'check');
  }
  return status;
}

function workflowCard(ui, { active, panel, running, recording }, item) {
  const { document, button, dispatch, run, confirm } = ui;
  const card = document.createElement('article');
  card.className = 'settings workflow';
  const status = statusLine(document, item, running);
  const actions = document.createElement('div');
  actions.className = 'actions workflow-actions';
  const recipe = item.kind === 'recipe';
  const activate = button(t(recipe ? 'runWorkflow' : 'checkNow'), undefined, {
    className: 'primary run-workflow',
    icon: recipe ? 'play' : 'refresh',
  });
  if (recipe && typedSteps(item).length) editorTrigger(activate, 'replay-form', (target) => run(item, target));
  else activate.onclick = () => run(item, activate);
  activate.disabled = running.includes(item.id) || (recipe && (active?.owner !== panel || !!recording));
  actions.append(activate, editTrigger(ui, item), button(t('delete'), () => {
    if (confirm(t('deleteWorkflowConfirm', { name: item.name }))) dispatch('workflow-remove', { workflowId: item.id });
  }, { className: 'quiet danger', icon: 'trash' }));
  card.append(...itemDetails(document, item), scheduleField(ui, item), status, actions);
  return card;
}

function promptCard(ui, item) {
  const { document, button, send, notice, runPrompt, dispatch } = ui;
  const card = document.createElement('article');
  card.className = 'settings workflow';
  const title = document.createElement('h3');
  title.textContent = item.name;
  const actions = document.createElement('div');
  actions.className = 'actions';
  const invoke = () => send('call', {
    name: 'browser_shortcuts', args: { action: 'run', shortcutId: item.id },
  }).then(({ prompt }) => runPrompt(prompt)).catch(notice);
  if (runPrompt) actions.append(button(t('runPrompt'), invoke, { className: 'primary', icon: 'play' }));
  actions.append(
    editTrigger(ui, item),
    button(t('delete'), () => dispatch('call', { name: 'browser_shortcuts', args: { action: 'delete', shortcutId: item.id } }), { className: 'quiet danger', icon: 'trash' }),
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

function bindWorkflowControls({ $, dispatch, readView }) {
  $('record-action').onclick = () => dispatch('workflow-record', { tabId: readView().active?.id });
  $('cancel-record').onclick = () => dispatch('workflow-cancel');
  $('resume-schedule').onclick = () => dispatch('workflow-resume');
  $('save-workflow').onsubmit = (event) => {
    event.preventDefault();
    dispatch('workflow-save', { name: $('workflow-name').value });
  };
  $('check-form').onsubmit = (event) => {
    event.preventDefault();
    dispatch('workflow-check-create', { tabId: readView().active?.id, name: $('check-name').value, phrase: $('check-phrase').value });
  };
}

function typedSteps(item) {
  return item.steps.flatMap((step, index) => step.action === 'type' ? [{ step, index }] : []);
}

function replayField(document, { step, index }) {
  const label = document.createElement('label');
  const title = document.createElement('span');
  setPanelText(title, 'workflowReplayField', { label: step.label });
  const input = document.createElement('input');
  input.name = String(index);
  input.required = true;
  input.maxLength = 2048; // Replay text has the same length limit as a recorded type step.
  input.autocomplete = 'off';
  label.append(title, input);
  return label;
}

function bindReplayForm({ document, $, readForm, readView, button, replay, resetForm, dispatch, send, notice }) {
  return function run(item, trigger) {
    if (item.kind === 'check') return dispatch('workflow-check', { workflowId: item.id });
    const tabId = readView().active?.id;
    const inputs = typedSteps(item);
    if (!inputs.length) return dispatch('workflow-run', { workflowId: item.id, tabId });
    const form = $('replay-form');
    form.replaceChildren();
    form.append(...inputs.map((entry) => replayField(document, entry)));
    const submit = button(t('runWorkflow'), undefined, { className: 'primary', icon: 'play' });
    submit.type = 'submit';
    const cancel = button(t('cancel'), resetForm);
    setPanelText(submit, 'runWorkflow');
    setPanelText(cancel, 'cancel');
    const actions = document.createElement('div');
    actions.className = 'actions';
    actions.append(submit, cancel);
    form.append(actions);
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
    replay.open(item.id, trigger);
    first?.focus();
  };
}
