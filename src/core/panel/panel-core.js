import { maxAttachmentBytes } from '../../protocol/limits.js';
import { permissionOrigin } from '../urls.js';
import { providerDefaults, providerUrl, runAssistant } from '../providers.js';
import { bindWorkflowPanel } from './workflow-panel.js';
import { bindPanelTabs, readElements, renderStatus, renderTab, selectPane } from './panel-render.js';
import { withBrowserDeadline } from '../browser-deadline.js';

let document;
let panelWindow;
let ports;
let deadline;
let elements;
let visualPanel;
let workflowPanel;
let screenshot;
let tabs;
let makeId;
let schedule;
let modelEdited = false;
let windowId;
let port;
let view;
let snapshotTab;
let refreshTimer;
let refreshing = false;
let refreshQueued = false;
let currentRun;
let history = [];
let config;
const pending = new Map();
const $ = (id) => document.getElementById(id);

function connect() {
  const channel = ports.panelChannel.connect();
  channel.onMessage((message) => {
    if (message.event === 'changed') return queueRefresh();
    const wait = pending.get(message.id);
    if (!wait) return;
    pending.delete(message.id);
    wait.cleanup();
    if (message.error) wait.reject(new Error(message.error));
    else wait.resolve(message.result);
  });
  channel.onClose(() => {
    if (port !== channel) return;
    port = undefined;
    for (const wait of pending.values()) {
      wait.cleanup();
      wait.reject(new Error('Ainsep restarted. Share the tab again.'));
    }
    pending.clear();
    queueRefresh();
  });
  return channel;
}

async function send(type, fields = {}, signal) {
  signal?.throwIfAborted();
  port ??= connect();
  const channel = port;
  const id = makeId();
  return new Promise((resolve, reject) => {
    const cancel = () => {
      pending.delete(id);
      try {
        channel.post({ type: 'cancel', callId: id });
      } catch {
        // The channel may already be closed. The local abort still rejects the request.
      }
      reject(signal.reason);
    };
    const cleanup = () => signal?.removeEventListener('abort', cancel);
    pending.set(id, { resolve, reject, cleanup });
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      channel.post({ id, type, windowId, ...fields });
    } catch (error) {
      pending.delete(id);
      cleanup();
      reject(error);
    }
  });
}

/** @param {string | Error} [error] */
function notice(error = '') {
  elements.notice.textContent = error instanceof Error ? error.message : error;
  elements.notice.hidden = !error;
  syncTaskPrompts();
}

function syncTaskPrompts() {
  $('task-prompts').hidden = [
    $('browser-status-error'),
    $('share-request'),
    elements.reviews,
    $('handoffs'),
    elements.notice,
  ].every((section) => section.hidden);
}

const switchPane = (selected) => selectPane(selected, tabs, $);

function button(label, handler, className) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  if (className) element.className = className;
  element.addEventListener('click', handler);
  return element;
}

function render(next) {
  view = next;
  renderTab(next, {
    $,
    document,
    elements,
    screenshot,
    readSnapshotTab: () => snapshotTab,
    button,
    share,
    shareEmbedded,
    review,
    send,
    notice,
  });
  syncTaskPrompts();
  renderTaskButton();
  renderStatus(next, { $, document, elements });
  workflowPanel.render(next);
  visualPanel?.render(next);
}

function queueRefresh() {
  refreshQueued = true;
  if (refreshTimer || refreshing) return;
  refreshTimer = schedule(refreshState, 30);
}

async function refreshState() {
  refreshTimer = undefined;
  refreshQueued = false;
  refreshing = true;
  $('retry-browser-status').disabled = true;
  try {
    if (windowId === undefined) {
      const current = await deadline(ports.ui.currentWindow(), 'The browser window did not respond.');
      if (!Number.isInteger(current?.id) || current.id < 1)
        throw new Error('AINSEP could not identify this browser window.');
      windowId = current.id;
    }
    const signal = AbortSignal.timeout(6500);
    const state = await send('state', {}, signal);
    $('browser-status-error').hidden = true;
    render(state);
  } catch (error) {
    if (view)
      render({
        ...view,
        active: undefined,
        workflows: undefined,
        embeds: [],
        requests: [],
        approvals: [],
        handoffs: [],
      });
    elements.title.textContent = 'Browser status unavailable';
    elements.connect.disabled = true;
    $('browser-status-message').textContent =
      error.name === 'TimeoutError' ? 'The AINSEP background did not respond.' : error.message;
    $('browser-status-error').hidden = false;
    syncTaskPrompts();
  } finally {
    $('retry-browser-status').disabled = false;
    refreshing = false;
    if (refreshQueued) queueRefresh();
  }
}

async function share(owner) {
  notice();
  const active = view?.active;
  if (!active) return;
  try {
    const granted =
      view.hasSiteAccess || (await ports.permissions.request({ origins: [permissionOrigin(new URL(active.origin))] }));
    if (!granted) throw new Error('The browser did not grant access to this site.');
    await send('share', { tabId: active.id, origin: active.origin, owner, transfer: Boolean(active.owner) });
    queueRefresh();
  } catch (error) {
    notice(error);
  }
}

async function shareEmbedded(tabId, frame) {
  notice();
  try {
    if (!frame.shared && !(await ports.permissions.request({ origins: [permissionOrigin(new URL(frame.origin))] }))) {
      throw new Error('The browser did not grant access to the embedded site.');
    }
    await send('share-embedded', {
      tabId,
      origin: frame.origin,
      rootDocumentId: frame.rootDocumentId,
      documentId: frame.documentId,
      enabled: !frame.shared,
    });
    queueRefresh();
  } catch (error) {
    notice(error);
  }
}

function review(approvalId, allow) {
  send('review', { approvalId, allow }).catch(notice);
}

function renderTaskButton() {
  const control = $('pause-task');
  control.hidden = !currentRun && !view?.taskPaused;
  control.textContent = view?.taskPaused ? 'Resume task' : 'Pause task';
}

function toggleTask() {
  const action = view?.taskPaused ? 'resume_task' : 'pause_task';
  send('call', { name: 'browser_handoff', args: { action } })
    .then(({ paused }) => {
      view.taskPaused = paused;
      renderTaskButton();
    })
    .catch(notice);
}

function bindControls() {
  $('pause-task').addEventListener('click', toggleTask);
  $('share').addEventListener('click', () => share());
  elements.chatShare.addEventListener('click', () => share());
  $('take-over').addEventListener('click', () => send('take-over', { tabId: view.active.id }).catch(notice));
  $('release').addEventListener('click', () => send('release', { tabId: view.active.id }).catch(notice));
  $('connect').addEventListener('click', () => {
    notice();
    send(view?.nativeEnabled ? 'disconnect' : 'connect').catch(notice);
  });
  $('companion-profile-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    notice();
    try {
      await send('companion-profile', { profile: $('companion-profile').value });
    } catch (error) {
      notice(error);
    }
  });
  $('stop').addEventListener('click', () => {
    currentRun?.abort();
    visualPanel?.stop();
    send('stop').catch(notice);
  });
}

function bindAttachments() {
  $('attach').addEventListener('click', () => $('files').click());
  $('files').addEventListener('change', async () => {
    const active = view?.active;
    const files = [...$('files').files];
    $('files').value = '';
    if (!active || !files.length) return;
    try {
      if (files.reduce((total, file) => total + file.size, 0) > maxAttachmentBytes) {
        throw new Error('Choose files totaling no more than 6 MiB.');
      }
      const selected = await Promise.all(
        files.map(async (file) => {
          const data = await new Promise((resolve, reject) => {
            const reader = new panelWindow.FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(file);
          });
          return { name: file.name, mimeType: file.type, data };
        }),
      );
      await send('attachments', { tabId: active.id, origin: active.origin, files: selected });
      notice();
    } catch (error) {
      notice(error);
    }
  });
  $('clear-files').addEventListener('click', () => {
    const active = view?.active;
    if (active) send('attachments', { tabId: active.id, origin: active.origin, files: [] }).catch(notice);
  });
}

function bindInspect() {
  $('inspect').addEventListener('click', async () => {
    notice();
    try {
      const tabId = view.active.id;
      const { frames, skippedFrames } = await send('call', { name: 'browser_snapshot', args: { tabId } });
      if (view?.active?.id !== tabId || view.active.owner !== view.panel) return;
      const rows = frames.flatMap((frame) => frame.elements);
      $('elements').replaceChildren(
        ...rows.map(({ role, label, disabled, manual }) => {
          const item = document.createElement('li');
          item.textContent = `${role} · ${label}${disabled ? ' (disabled)' : ''}${manual ? ' (manual)' : ''}`;
          return item;
        }),
      );
      if (!rows.length || skippedFrames) {
        const item = document.createElement('li');
        item.textContent = rows.length
          ? `${skippedFrames} frame(s) outside this snapshot.`
          : 'No controls found in this snapshot.';
        $('elements').append(item);
      }
      snapshotTab = tabId;
      elements.outline.hidden = false;
      elements.outline.open = true;
    } catch (error) {
      notice(error);
    }
  });
}

function readForm() {
  return {
    provider: elements.provider.value,
    endpoint: elements.endpoint.value.trim(),
    model: elements.model.value.trim(),
    key: elements.key.value.trim(),
  };
}

function syncProviderFields() {
  const isCompatible = elements.provider.value === 'openai';
  $('endpoint-label').hidden = !isCompatible;
  elements.endpoint.required = isCompatible;
}

function bindModel() {
  elements.endpoint.value = providerDefaults.openai;
  elements.provider.addEventListener('change', syncProviderFields);
  syncProviderFields();
  const modelForm = $('model-form');
  modelForm.addEventListener('input', () => {
    modelEdited = true;
  });
  modelForm.addEventListener('submit', saveModel);
}

async function restoreModel() {
  try {
    const { ainsepModel } = await deadline(
      ports.storage.session.get('ainsepModel'),
      'Saved model settings are unavailable.',
    );
    if (!ainsepModel || config) return;
    config = ainsepModel;
    if (!modelEdited) {
      for (const field of ['provider', 'endpoint', 'model', 'key']) elements[field].value = config[field];
      syncProviderFields();
    }
    elements.chatStatus.textContent = `Model: ${config.model}`;
  } catch {
    if (!config) elements.chatStatus.textContent = 'Saved model settings are unavailable. Open API key to set up Chat.';
  }
}

async function saveModel(event) {
  event.preventDefault();
  notice();
  const next = readForm();
  try {
    const url = providerUrl(next.provider, next.endpoint, next.model);
    const granted = await ports.permissions.request({ origins: [permissionOrigin(url)] });
    if (!granted) throw new Error('The browser did not grant access to the model endpoint.');
    currentRun?.abort();
    await ports.storage.session.set({ ainsepModel: next });
    config = next;
    history = [];
    elements.messages.replaceChildren();
    switchPane($('chat-tab'));
    elements.prompt.focus();
    syncMessages();
    elements.chatStatus.textContent = `Model: ${config.model}`;
  } catch (error) {
    notice(error);
  }
}

function message(role, text) {
  const entry = document.createElement('div');
  entry.className = 'message';
  entry.dataset.role = role;
  entry.textContent = text;
  elements.messages.append(entry);
  syncMessages();
}

function syncMessages() {
  elements.clear.disabled = Boolean(currentRun) || !elements.messages.childElementCount;
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

function bindMessages() {
  $('clear').addEventListener('click', () => {
    if (currentRun) return;
    history = [];
    elements.messages.replaceChildren();
    syncMessages();
  });
  elements.prompt.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!currentRun && !event.repeat) $('prompt-form').requestSubmit();
  });
  $('prompt-form').addEventListener('submit', sendPrompt);
}

async function sendPrompt(event) {
  event.preventDefault();
  if (currentRun) return;
  notice();
  if (!config) {
    switchPane($('credentials-tab'));
    elements.provider.focus();
    notice('Choose a model before sending a message.');
    return;
  }
  const prompt = elements.prompt.value.trim();
  if (!prompt) return;
  elements.prompt.value = '';
  message('user', prompt);
  currentRun = new AbortController();
  const { signal } = currentRun;
  elements.send.disabled = true;
  elements.clear.disabled = true;
  renderTaskButton();
  elements.chatStatus.textContent = 'Waiting for the model…';
  await runPrompt(prompt, signal);
  currentRun = undefined;
  renderTaskButton();
  elements.send.disabled = false;
  syncMessages();
  elements.chatStatus.textContent = config?.model ?? '';
}

async function runPrompt(prompt, signal) {
  const taskId = await send('begin-task', { prompt }, signal).catch(() => undefined);
  let outcome = 'completed';
  try {
    history = await runAssistant(ports, {
      config,
      prompt,
      history,
      signal,
      beforeStep: () => send('wait-task', {}, signal),
      call: (name, args) => send('call', { name, args, ...(taskId && { taskId }) }, signal),
      onText: (text) => message('assistant', text),
      onTool: (name) => {
        elements.chatStatus.textContent = name.replace(/^browser_/, '').replaceAll('_', ' ');
      },
    });
  } catch (error) {
    outcome = signal.aborted ? 'stopped' : 'failed';
    message('error', signal.aborted ? 'Run stopped.' : error.message);
  } finally {
    if (taskId) await send('finish-task', { taskId, outcome }).catch(notice);
  }
}

const readView = () => view;

function bindWorkflowControls(window) {
  workflowPanel = bindWorkflowPanel(ports, {
    document,
    confirm: (message) => window.confirm(message),
    makeOption: (name, value) => new window.Option(name, value),
    readForm: (form) => Object.fromEntries(new window.FormData(form)),
    send,
    notice,
    button,
    readView,
    runPrompt: (prompt) => {
      switchPane($('chat-tab'));
      elements.prompt.value = prompt;
      $('prompt-form').requestSubmit();
    },
  });
}

function bindScreenshotControls(bindScreenshot) {
  screenshot = bindScreenshot?.({
    send,
    notice,
    readView,
    appendMessage: (block) => {
      elements.messages.append(block);
      switchPane($('chat-tab'));
      syncMessages();
    },
  });
}

function watchPanel(window, setRefreshInterval) {
  window.addEventListener('focus', queueRefresh);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) queueRefresh();
  });
  setRefreshInterval(() => {
    if (!document.hidden) queueRefresh();
  }, 12_000);
}

/**
 * @typedef {{send: typeof send, readView: typeof readView}} PanelBinding
 * @typedef {PanelBinding & {notice: typeof notice, appendMessage: (block: HTMLElement) => void}} ScreenshotBinding
 * @typedef {object} PanelOptions
 * @property {Window} [window]
 * @property {(controls: PanelBinding) => {render: (view: object) => void, stop: () => void}} [bindVisualPanel]
 * @property {(controls: ScreenshotBinding) => {
 *   render: (own: boolean) => void,
 *   approvalPreview: (preview: string, points: {x: number, y: number}[]) => HTMLElement,
 * }} [bindScreenshot]
 * @property {() => string} [newId]
 * @property {typeof setTimeout} [setTimeout]
 * @property {typeof clearTimeout} [clearTimeout]
 * @property {typeof setInterval} [setRefreshInterval]
 *
 * @param {import('../ports.js').Ports} panelPorts
 * @param {PanelOptions} [options]
 */
export function startPanel(
  panelPorts,
  {
    window,
    bindVisualPanel,
    bindScreenshot,
    newId = () => window.crypto.randomUUID(),
    setTimeout: setTimer = setTimeout,
    clearTimeout: clearTimer = clearTimeout,
    setRefreshInterval = setInterval,
  } = {},
) {
  ports = panelPorts;
  deadline = (promise, message, milliseconds) =>
    withBrowserDeadline(promise, message, {
      milliseconds,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    });
  panelWindow = window;
  document = window.document;
  makeId = newId;
  schedule = setTimer;
  elements = readElements($);
  tabs = [...document.querySelectorAll('[role="tab"]')];
  bindWorkflowControls(window);
  visualPanel = bindVisualPanel?.({ send, readView });
  bindPanelTabs(tabs, switchPane);
  $('retry-browser-status').addEventListener('click', queueRefresh);
  bindControls();
  bindAttachments();
  bindScreenshotControls(bindScreenshot);
  bindInspect();
  bindModel();
  bindMessages();
  queueRefresh();
  void restoreModel();
  watchPanel(window, setRefreshInterval);
}
