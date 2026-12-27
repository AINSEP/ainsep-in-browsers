import { checkMessage } from '../sidebar-check-copy.js';
import { panelLanguage, setPanelText, t } from './panel-copy.js';
import { localizedNotice, localizedStatus } from './panel-status-copy.js';
import { rememberCardFocus } from './panel-focus.js';
import { prependIcon } from './panel-icons.js';
import { bindInlineEditor, bindShortcutEditor } from './shortcut-editor.js';
import { addressPrefix } from '../urls.js';

// Common intervals in minutes. Any other whole number is entered as a custom one.
const frequencies = [[0, 'scheduleUnscheduled'], [60, 'scheduleHourly'], [1440, 'scheduleDaily'], [10080, 'scheduleWeekly']];

/**
 * @typedef {object} WorkflowPanelOptions
 * @property {Document} [document]
 * @property {(name: string, value: number | string) => HTMLOptionElement} [makeOption]
 * @property {(form: HTMLFormElement) => Record<string, FormDataEntryValue>} [readForm]
 * @property {(message: string) => boolean} [confirm]
 * @property {(type: string, fields?: object) => Promise<unknown>} [send]
 * @property {(error?: string | Error) => void} [notice]
 * @property {(label: string, handler: (event: MouseEvent) => void, options?: { className?: string, icon?: string }) => HTMLButtonElement} [button]
 * @property {(prompt: string) => void} [runPrompt]
 * @property {() => {active?: {id: number, owner?: string}}} [readView]
 */

function renderRecordingControls($, { workflows, active, running, recording }, forms) {
  const canRecord = Boolean(workflows && active?.owner);
  /** @type {HTMLButtonElement} */ ($('record-action')).disabled = !canRecord || Boolean(recording) || running.length > 0;
  forms.check(canRecord);
  forms.recording(Boolean(recording));
  $('save-workflow').hidden = !recording;
  setPanelText($('record-action'), recording ? 'recordingActions' : 'recordWorkflow', { count: recording?.count });
}

export function bindWorkflowPanel(/** @type {WorkflowPanelOptions} */ { document, makeOption, readForm, confirm, send, notice, button, readView, runPrompt } = {}) {
  const $ = (id) => document.getElementById(id);
  const dispatch = (request, values = {}) => send(request, values).then(() => notice()).catch(notice);
  const toggle = $('new-shortcut');
  const editor = bindInlineEditor($('shortcut-editor'), toggle);
  const replay = bindInlineEditor($('replay-form'), toggle);
  const edit = bindShortcutEditor({ $, readForm, send, notice, inline: editor });
  const playback = bindReplayForm({ document, $, readForm, readView, button, replay, dispatch, send, notice });
  const forms = bindWorkflowControls({ $, dispatch, send, notice, readView });
  const list = $('workflow-list');
  const ui = { document, makeOption, button, dispatch, run: playback.run, confirm, edit, send, notice, runPrompt };
  let previous;

  function render({ active, panel, workflows, chatReady }) {
    const { paused, items, running, recording } = workflows ?? { items: [], running: [] };
    $('workflow-unavailable').hidden = Boolean(workflows);
    $('schedule-paused').hidden = !paused;
    renderRecordingControls($, { workflows, active, running, recording }, forms);
    if (!workflows) {
      previous = undefined;
      playback.available(false);
      const restoreFocus = rememberCardFocus(list, toggle);
      for (const control of list.querySelectorAll('[data-focus-control]')) {
        /** @type {HTMLButtonElement | HTMLSelectElement} */ (control).disabled = true;
      }
      restoreFocus();
      return;
    }
    const key = JSON.stringify([panelLanguage(), active?.id, active?.owner, panel, workflows, chatReady]);
    if (previous === key) return;
    previous = key;
    const restoreFocus = rememberCardFocus(list, toggle);
    const cards = buildCards(ui, { active, panel, running, recording, chatReady }, items);
    editor.refresh((id) => cards.get(id)?.querySelector('.edit-workflow'));
    const trigger = replay.refresh((id) => cards.get(id)?.querySelector('.run-workflow'));
    playback.available(Boolean(trigger && !trigger.disabled));
    renderWorkflowGroups($, items, cards);
    restoreFocus();
  }

  return { render };
}

function buildCards(ui, view, items) {
  return new Map(items.map((item) => {
    const card = item.kind === 'prompt' ? promptCard(ui, view, item) : workflowCard(ui, view, item);
    card.dataset.focusItem = item.id;
    return [item.id, card];
  }));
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

const isPreset = (minutes) => frequencies.some(([value]) => value === minutes);

function showSchedule({ frequency, interval }, minutes) {
  const preset = isPreset(minutes);
  frequency.value = preset ? String(minutes) : 'custom';
  interval.hidden = preset;
  interval.value = preset ? '' : String(minutes);
}

function scheduleSaver({ send, notice }, item, controls) {
  let saved = item.minutes ?? 0;
  let latest = 0;
  showSchedule(controls, saved);
  return async (minutes) => {
    const request = ++latest;
    try {
      await send('workflow-schedule', { workflowId: item.id, minutes });
      saved = minutes;
      notice();
    } catch (error) {
      if (request === latest) showSchedule(controls, saved);
      notice(error);
    }
  };
}

function intervalInput(document, item) {
  const interval = document.createElement('input');
  interval.type = 'number';
  interval.min = '1';
  interval.step = '1';
  interval.setAttribute('aria-label', t('scheduleMinutesFor', { name: item.name }));
  interval.dataset.focusControl = 'scheduleMinutes';
  return interval;
}

function frequencySelect({ document, makeOption }, item) {
  const frequency = document.createElement('select');
  frequency.setAttribute('aria-label', t('scheduleFor', { name: item.name }));
  for (const [minutes, name] of frequencies) frequency.add(makeOption(t(name), minutes));
  frequency.add(makeOption(t('scheduleCustom'), 'custom'));
  frequency.dataset.focusControl = 'schedule';
  return frequency;
}

function scheduleField(ui, item) {
  const label = ui.document.createElement('label');
  label.className = 'schedule-field';
  const title = ui.document.createElement('span');
  setPanelText(title, 'schedule');
  const frequency = frequencySelect(ui, item);
  const interval = intervalInput(ui.document, item);
  const save = scheduleSaver(ui, item, { frequency, interval });
  frequency.onchange = async () => {
    interval.hidden = frequency.value !== 'custom';
    if (interval.hidden) await save(Number(frequency.value));
    else interval.focus();
  };
  // An emptied field is not zero: only the Unscheduled choice removes a schedule.
  interval.onchange = async () => {
    if (interval.value) await save(Number(interval.value));
  };
  label.append(title, frequency, interval);
  return label;
}

function itemDetails(document, item) {
  const header = document.createElement('header');
  const title = document.createElement('h3');
  title.textContent = item.name;
  const source = document.createElement('p');
  source.className = 'secondary';
  source.textContent = addressPrefix(item.origin) + item.path;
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
  trigger.dataset.focusControl = 'edit';
  return editorTrigger(trigger, 'shortcut-editor', (target) => edit(item, target));
}

function statusLine(document, item, running) {
  const status = document.createElement('p');
  status.className = 'secondary workflow-status';
  status.textContent = workflowStatus(item, running);
  status.hidden = !status.textContent;
  const found = item.outcome?.matched ?? item.outcome?.status === 'Phrase found.';
  if (found && !running.includes(item.id) && !item.due) {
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
  activate.dataset.focusControl = 'run';
  if (recipe && typedSteps(item).length) editorTrigger(activate, 'replay-form', (target) => run(item, target));
  else activate.onclick = () => run(item, activate);
  activate.disabled = running.includes(item.id) || (recipe && (active?.owner !== panel || !!recording));
  const remove = button(t('delete'), () => {
    if (confirm(t('deleteWorkflowConfirm', { name: item.name }))) dispatch('workflow-remove', { workflowId: item.id });
  }, { className: 'quiet danger', icon: 'trash' });
  remove.dataset.focusControl = 'delete';
  actions.append(activate, editTrigger(ui, item), remove);
  card.append(...itemDetails(document, item), scheduleField(ui, item), status, actions);
  return card;
}

function promptCard(ui, { chatReady }, item) {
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
  if (chatReady) {
    const activate = button(t('runPrompt'), invoke, { className: 'primary', icon: 'play' });
    activate.dataset.focusControl = 'run';
    actions.append(activate);
  }
  const remove = button(t('delete'), () => dispatch('call', {
    name: 'browser_shortcuts', args: { action: 'delete', shortcutId: item.id },
  }), { className: 'quiet danger', icon: 'trash' });
  remove.dataset.focusControl = 'delete';
  actions.append(editTrigger(ui, item), remove);
  card.append(title, actions);
  return card;
}

function workflowStatus(item, running) {
  if (running.includes(item.id)) return t('workflowRunning');
  if (item.due) return t('workflowReady');
  if (item.outcome?.copy) return formatWorkflowCopy(item.outcome.copy);
  const status = item.outcome?.status ?? '';
  if (status === 'Phrase found.' || status === 'Phrase not found in the first 80,000 page characters.') {
    const message = checkMessage(status === 'Phrase found.');
    return t(message.key, message.values);
  }
  const prefix = 'Check stopped. ';
  if (status.startsWith(prefix)) return t('checkStopped', { message: localizedStatus(status.slice(prefix.length)) });
  return localizedStatus(status);
}

function formatWorkflowCopy({ key, values }) {
  if (values?.message === undefined) return t(key, values);
  return t(key, { ...values, message: localizedNotice(values.message) });
}

function bindPendingSubmit(form, save, { notice, clear }) {
  const submit = form.querySelector('button[type=submit]');
  let pending = false;
  let available = true;
  const sync = () => {
    const disabled = pending || !available;
    if (disabled && form.ownerDocument.activeElement === submit) form.querySelector('input').focus();
    submit.disabled = disabled;
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    pending = true;
    sync();
    try {
      await save();
      if (clear) form.reset();
      notice();
    } catch (error) {
      notice(error);
    } finally {
      pending = false;
      sync();
    }
  };
  return (next) => {
    available = next;
    sync();
  };
}

function bindWorkflowControls({ $, dispatch, send, notice, readView }) {
  $('record-action').onclick = () => dispatch('workflow-record', { tabId: readView().active?.id });
  $('cancel-record').onclick = () => dispatch('workflow-cancel');
  $('resume-schedule').onclick = () => dispatch('workflow-resume');
  return {
    recording: bindPendingSubmit($('save-workflow'), () => send('workflow-save', {
      name: $('workflow-name').value,
    }), { notice, clear: false }),
    check: bindPendingSubmit($('check-form'), () => send('workflow-check-create', {
      tabId: readView().active?.id, name: $('check-name').value, phrase: $('check-phrase').value,
    }), { notice, clear: true }),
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

function replayActions(document, button, reset) {
  const submit = button(t('runWorkflow'), undefined, { className: 'primary', icon: 'play' });
  submit.type = 'submit';
  const cancel = button(t('cancel'), reset);
  setPanelText(submit, 'runWorkflow');
  setPanelText(cancel, 'cancel');
  const actions = document.createElement('div');
  actions.className = 'actions';
  actions.append(submit, cancel);
  return actions;
}

function bindReplayForm({ document, $, readForm, readView, button, replay, dispatch, send, notice }) {
  const form = $('replay-form');
  let setAvailable;
  function reset() {
    replay.close();
    form.replaceChildren();
    setAvailable = undefined;
  }

  function run(item, trigger) {
    if (item.kind === 'check') return dispatch('workflow-check', { workflowId: item.id });
    const inputs = typedSteps(item);
    if (!inputs.length) return dispatch('workflow-run', { workflowId: item.id, tabId: readView().active?.id });
    if (replay.collapse(item.id)) {
      reset();
      return;
    }
    form.replaceChildren(...inputs.map((entry) => replayField(document, entry)), replayActions(document, button, reset));
    const first = form.querySelector('input');
    async function save() {
      await send('workflow-run', { workflowId: item.id, tabId: readView().active?.id, values: readForm(form) });
      // A response can arrive after this draft was closed or replaced.
      if (form.querySelector('input') === first) reset();
    }
    setAvailable = bindPendingSubmit(form, save, { notice, clear: false });
    replay.open(item.id, trigger);
    first.focus();
  }

  return {
    run,
    available(next) {
      setAvailable?.(next);
    },
  };
}
