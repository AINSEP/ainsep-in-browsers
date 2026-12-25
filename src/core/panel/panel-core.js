import { resetPanelLanguage, setPanelText, t } from './panel-copy.js';
import { bindPanelPreferences } from './panel-preferences.js';
import { setPanelNotice } from './panel-status-copy.js';
import { prependIcon, setIcon } from './panel-icons.js';
import { permissionOrigin } from '../urls.js';
import { providerDefaults, providerUrl } from '../providers.js';
import { bindWorkflowPanel } from './workflow-panel.js';
import { readElements, renderStatus, renderTab } from './panel-render.js';
import { bindHeaderTooltip } from './header-tooltip.js';
import { bindPanelNavigation } from './panel-navigation.js';
import { bindAgentFeed, renderStopButton } from './panel-agents.js';
import { bindNotices } from './panel-notices.js';
import { appendChatEntry } from './panel-transcript.js';
import { bindTabTools } from './panel-tab-tools.js';
import { withBrowserDeadline } from '../browser-deadline.js';

let document;
let ports;
let deadline;
let elements;
let visualPanel;
let workflowPanel;
let screenshot;
let showPane;
let toasts;
let renderAgents;
let refreshTooltip;
let preferences;
let alertsEnabled = true;
// Keep instructions in MCP clients so the composer cannot send to an absent listener or require provider setup.
const sidebarChatEnabled = false;
let chatEnabled;
let modelChoice;
let makeId;
let schedule;
let modelEdited = false;
let windowId;
let windowLookup;
let port;
let view;
let snapshotTab;
let cancelTimer;
let stabilityTimer;
// A port that answers once and immediately closes is still restarting.
const stableConnectionMs = 1000;
// Coalesce ordinary notifications for one short burst. Back off failed reconnects to the polling interval.
const refreshDelay = 30;
let retryDelay = refreshDelay;
let refreshTimer;
let refreshing = false;
let refreshQueued = false;
let starting = false;
let renderedMessages = [];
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
    // A queued live update must not bypass the reconnect delay after a disconnect.
    cancelTimer(refreshTimer);
    refreshTimer = undefined;
    cancelTimer(stabilityTimer);
    stabilityTimer = undefined;
    for (const wait of pending.values()) {
      wait.cleanup();
      wait.reject(new Error('panelRestarted'));
    }
    pending.clear();
    queueRefresh();
    // Repeated background restarts must not cause a tight reconnect loop.
    retryDelay = Math.min(12000, retryDelay * 2);
  });
  return channel;
}

function identifyWindow() {
  // Model settings can load before the first state refresh. Chat writes and reads must use the same window.
  windowLookup ??= deadline(ports.ui.currentWindow(), 'browserWindowTimeout')
    .then((current) => {
      if (!Number.isInteger(current?.id) || current.id < 1) throw new Error('browserWindowUnknown');
      windowId = current.id;
    })
    .finally(() => {
      windowLookup = undefined;
    });
  return windowLookup;
}

async function send(type, fields = {}, signal) {
  if (windowId === undefined) await identifyWindow();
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
  toasts.show(error);
}

const enableAlerts = () => preferences.enableAlerts();

function syncTaskPrompts() {
  $('task-prompts').hidden = [$('share-request'), elements.reviews, $('handoffs')].every((section) => section.hidden);
}

function button(label, handler, options = {}) {
  const { className, icon } = options;
  const element = document.createElement('button');
  element.type = 'button';
  const caption = document.createElement('span');
  caption.dataset.copyPart = '';
  caption.textContent = label;
  element.append(caption);
  if (className) element.className = className;
  if (icon) prependIcon(element, icon);
  if (handler) element.addEventListener('click', handler);
  return element;
}

function render(next) {
  view = next;
  const display = { ...next, alerts: alertsEnabled };
  renderTab(display, {
    $,
    document,
    elements,
    screenshot,
    snapshotTab,
    button,
    share,
    review,
    send,
    notice,
    enableAlerts,
  });
  syncTaskPrompts();
  if (chatEnabled) {
    renderChat(next.chat);
    renderTaskButton();
  }
  renderStatus(next, { $, document, elements });
  renderAgents(next.agents, next.handoffs);
  if (next.pageSendNotice) notice(next.pageSendNotice);
  renderStopButton($('stop'), next.running);
  toasts.companionError(next.nativeStatus);
  refreshTooltip();
  workflowPanel.render(display);
  visualPanel?.render(next);
}

function queueRefresh() {
  refreshQueued = true;
  if (refreshTimer || refreshing) return;
  refreshTimer = schedule(refreshState, port ? refreshDelay : retryDelay);
}

function noteSuccessfulRefresh() {
  if (!port || retryDelay === refreshDelay || stabilityTimer !== undefined) return;
  stabilityTimer = schedule(() => {
    retryDelay = refreshDelay;
    stabilityTimer = undefined;
  }, stableConnectionMs);
}

async function refreshState() {
  refreshTimer = undefined;
  refreshQueued = false;
  refreshing = true;
  $('retry-browser-status').disabled = true;
  try {
    if (windowId === undefined) await identifyWindow();
    const signal = AbortSignal.timeout(6500);
    const state = await send('state', {}, signal);
    $('browser-status-error').hidden = true;
    noteSuccessfulRefresh();
    render(state);
  } catch (error) {
    if (view)
      render({
        ...view,
        nativeStatus: 'Disconnected',
        nativeEnabled: false,
        active: undefined,
        workflows: undefined,
        requests: [],
        approvals: [],
        handoffs: [],
        agents: [],
        running: {},
      });
    setPanelText(elements.title, 'browserStatusUnavailable');
    elements.connect.disabled = true;
    if (error.name === 'TimeoutError') setPanelText($('browser-status-message'), 'backgroundTimeout');
    else setPanelNotice($('browser-status-message'), error);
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
    if (!granted) throw new Error('sitePermissionDenied');
    await send('share', { tabId: active.id, origin: active.origin, owner, transfer: Boolean(active.owner) });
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
  control.hidden = !chatBusy() && !view?.taskPaused;
  $('task-controls').hidden = control.hidden;
  setPanelText(control, view?.taskPaused ? 'resumeTask' : 'pauseTask');
  setIcon(control, view?.taskPaused ? 'play' : 'pause');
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
  $('share').addEventListener('click', () => share());
  $('take-over').addEventListener('click', () => {
    if (view?.active) send('take-over', { tabId: view.active.id }).catch(notice);
  });
  $('release').addEventListener('click', () => {
    if (view?.active) send('release', { tabId: view.active.id }).catch(notice);
  });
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
    send('stop')
      .then((counts) => {
        visualPanel?.stop();
        toasts.stopped(counts);
      })
      .catch(notice);
  });
}

function readForm() {
  return {
    provider: elements.provider.value,
    endpoint: elements.endpoint.value.trim(),
    model: elements.model.value.trim(),
    key: elements.key.value.trim(),
    ...(elements.effort.value && { effort: elements.effort.value }),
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
  $('choose-agent').addEventListener('click', () => chooseModel('agent'));
  $('choose-provider').addEventListener('click', () => chooseModel('provider'));
  renderModelPicker();
}

async function restoreModel() {
  try {
    const { ainsepModel } = await deadline(ports.storage.session.get('ainsepModel'), 'modelSettingsUnavailable');
    if (!ainsepModel || config) return;
    config = ainsepModel;
    if (!modelEdited) {
      for (const field of ['provider', 'endpoint', 'model', 'key', 'effort'])
        elements[field].value = config[field] ?? '';
      syncProviderFields();
    }
    renderModelPicker();
  } catch {
    if (!config) notice('modelSettingsUnavailable');
  }
}

async function saveModel(event) {
  event.preventDefault();
  notice();
  const next = readForm();
  try {
    const url = providerUrl(next.provider, next.endpoint, next.model);
    const granted = await ports.permissions.request({ origins: [permissionOrigin(url)] });
    if (!granted) throw new Error('modelPermissionDenied');
    await send('clear-chat');
    await ports.storage.session.set({ ainsepModel: next });
    config = next;
    resetChat();
    chooseModel('provider');
    showPane('chat');
  } catch (error) {
    notice(error);
  }
}

function chatBusy() {
  return starting || Boolean(view?.chat?.running);
}

function syncComposer() {
  elements.send.hidden = !elements.prompt.value.trim();
  elements.send.disabled = chatBusy();
}

function scrollChat() {
  elements.messages.scrollTop = elements.messages.scrollHeight;
}

function selectedModel() {
  return modelChoice ?? (view?.nativeStatus === 'Connected' && !config?.key ? 'agent' : 'provider');
}

function modelLabel() {
  if (!config) return '';
  const provider = [...elements.provider.options].find(({ value }) => value === config.provider)?.textContent;
  const effort = t({ low: 'low', medium: 'medium', high: 'high' }[config.effort] ?? 'modelDefaultEffort');
  return t('modelLabel', { provider, model: config.model, effort });
}

function renderModelPicker() {
  const agent = selectedModel() === 'agent';
  const configured = modelLabel();
  $('choose-agent').setAttribute('aria-pressed', String(agent));
  $('choose-provider').setAttribute('aria-pressed', String(!agent));
  $('choose-provider').querySelector('[data-copy-part]').textContent = configured;
  $('choose-provider').hidden = !configured;
  $('model-label').textContent = agent ? t('connectedAgentMcp') : configured || t('chooseModel');
}

function chooseModel(value) {
  modelChoice = value;
  renderModelPicker();
  elements.prompt.focus();
}

function differentEntry(entry, next) {
  return entry.text !== next?.text || entry.role !== next.role || entry.agent !== next.agent;
}

function renderChat(chat) {
  const messages = (chat?.messages ?? []).filter(({ role }) => role !== 'step');
  const previous = renderedMessages;
  if (previous.some((entry, index) => differentEntry(entry, messages[index]))) {
    elements.messages.replaceChildren();
    renderedMessages = [];
  }
  for (const [index, entry] of messages.slice(renderedMessages.length).entries()) {
    if (entry.role !== 'error') appendChatEntry(elements.messages, document, entry);
    else if (differentEntry(entry, previous[renderedMessages.length + index])) notice(entry.text);
  }
  if (renderedMessages.length !== messages.length) scrollChat();
  renderedMessages = messages;
  syncComposer();
  renderModelPicker();
  elements.chatStatus.textContent = chatBusy() ? busyLabel(chat?.tool) : '';
}

function busyLabel(tool) {
  return tool
    ? (tool.startsWith('browser_') ? tool.slice('browser_'.length) : tool).replaceAll('_', ' ')
    : t('modelWaiting');
}

function resetChat() {
  renderedMessages = [];
  elements.messages.replaceChildren();
  notice();
  queueRefresh();
}

function clearChat() {
  if (chatBusy()) return;
  elements.prompt.value = '';
  syncComposer();
  if (elements.messages.childElementCount || renderedMessages.length) send('clear-chat').then(resetChat).catch(notice);
}

function bindMessages() {
  elements.prompt.addEventListener('input', syncComposer);
  elements.prompt.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!chatBusy() && !event.repeat) $('prompt-form').requestSubmit();
  });
  $('prompt-form').addEventListener('submit', sendPrompt);
}

function promptRoute() {
  const agent = selectedModel() === 'agent';
  if (agent && view?.nativeStatus !== 'Connected') {
    notice('connectToChat');
    return undefined;
  }
  if (!agent && (!config || (config.provider !== 'openai' && !config.key))) return undefined;
  return agent ? 'agent-chat' : 'start-chat';
}

async function sendPrompt(event) {
  event.preventDefault();
  if (chatBusy()) return;
  notice();
  const prompt = elements.prompt.value.trim();
  if (!prompt) return;
  const type = promptRoute();
  if (!type) return;
  starting = true;
  renderChat(view?.chat);
  renderTaskButton();
  try {
    await send(type, { prompt });
    elements.prompt.value = '';
  } catch (error) {
    notice(error);
  } finally {
    starting = false;
    renderChat(view?.chat);
    renderTaskButton();
    queueRefresh();
  }
}

const readView = () => view;
const rememberSnapshot = (active) => (snapshotTab = active);

function bindWorkflowControls(window) {
  workflowPanel = bindWorkflowPanel({
    document,
    confirm: (message) => window.confirm(message),
    makeOption: (name, value) => new window.Option(name, value),
    readForm: (form) => Object.fromEntries(new window.FormData(form)),
    send,
    notice,
    button,
    readView,
    runPrompt: chatEnabled ? runShortcutPrompt : undefined,
  });
}

function runShortcutPrompt(prompt) {
  showPane('chat');
  elements.prompt.value = prompt;
  $('prompt-form').requestSubmit();
}

function bindChatControls() {
  if (!chatEnabled) return;
  elements.prompt.disabled = false;
  elements.prompt.dataset.copyPlaceholder = 'chatPrompt';
  elements.prompt.placeholder = t('chatPrompt');
  for (const id of ['clear', 'compose-actions']) $(id).hidden = false;
  $('pause-task').addEventListener('click', toggleTask);
  elements.chatShare.addEventListener('click', () => share());
  bindModel();
  bindMessages();
  void restoreModel();
}

const pickCancelled = Symbol('pick-cancelled');
let activePick;

function cancelPick() {
  const pick = activePick;
  if (!pick) return;
  activePick = undefined;
  pick.abort.abort(pickCancelled);
  notice('');
}

function cancelPickOnEscape(event) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  cancelPick();
}

async function runPageSend(type, owner, signal) {
  try {
    const receipt = await send(type, { owner }, signal);
    notice(receipt ? 'pageSendComplete' : '');
  } catch (error) {
    if (error !== pickCancelled) notice(error);
  }
}

async function sendAgentPage(type, owner) {
  if (type !== 'pick-element') {
    notice('');
    return runPageSend(type, owner);
  }
  const samePick = activePick?.owner === owner;
  cancelPick();
  if (samePick) return;
  const pick = { owner, abort: new AbortController() };
  activePick = pick;
  // The page has its own Escape handler; this one serves a user whose focus is still in the sidebar.
  document.addEventListener('keydown', cancelPickOnEscape);
  notice('pagePickInstruction');
  await runPageSend(type, owner, pick.abort.signal);
  if (activePick === pick) activePick = undefined;
  if (!activePick) document.removeEventListener('keydown', cancelPickOnEscape);
}

function bindPanelViews(window, timers) {
  refreshTooltip = bindHeaderTooltip(window);
  showPane = bindPanelNavigation($, document, { storage: ports.storage.local, chatEnabled, clearChat });
  toasts = bindNotices($, timers);
  renderAgents = bindAgentFeed($, document, {
    stop: (owner) => send('stop-agent', { owner }).catch(notice),
    follow: (owner, enabled) => send('follow-agent', { owner, enabled }).catch(notice),
    sendPage: sendAgentPage,
    focusTab: (tabId) =>
      ports.browser
        .focusTab(tabId)
        .then(queueRefresh)
        .catch(() => notice('agentTabOpenFailed')),
  });
}

function bindPreferences(window, { languages, requestCatalogue }) {
  preferences = bindPanelPreferences(window, ports.storage.local, {
    languages,
    requestCatalogue,
    failed: notice,
    changed(enabled) {
      alertsEnabled = enabled;
      if (view) render(view);
      toasts.refresh();
      refreshTooltip();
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
 * @typedef {PanelBinding & {notice: typeof notice}} ScreenshotBinding
 * @typedef {object} PanelOptions
 * @property {Window} [window]
 * @property {string} [installCommand]
 * @property {boolean} [chatEnabled]
 * @property {import('../sidebar-language.js').SidebarLanguage[]} [languages]
 * @property {typeof fetch} [requestCatalogue]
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
    chatEnabled: enableChat = sidebarChatEnabled,
    languages,
    requestCatalogue,
    installCommand = 'node src/companion/ainsep.mjs install YOUR_EXTENSION_ID',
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
  document = window.document;
  resetPanelLanguage(document);
  chatEnabled = enableChat;
  makeId = newId;
  schedule = setTimer;
  cancelTimer = clearTimer;
  elements = readElements($);
  bindPanelViews(window, { setTimer, clearTimer });
  $('companion-install-command').textContent = installCommand;
  bindWorkflowControls(window);
  visualPanel = bindVisualPanel?.({ send, readView });
  $('retry-browser-status').addEventListener('click', queueRefresh);
  bindControls();
  bindTabTools({ $, document, window, send, readView, notice, saveSnapshot: rememberSnapshot });
  screenshot = bindScreenshot?.({ send, notice, readView });
  bindChatControls();
  bindPreferences(window, { languages, requestCatalogue });
  queueRefresh();
  watchPanel(window, setRefreshInterval);
}
