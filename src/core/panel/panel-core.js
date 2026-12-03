import { maxAttachmentBytes } from '../../protocol/limits.js';
import { permissionOrigin } from '../urls.js';
import { providerDefaults, providerUrl, runAssistant } from '../providers.js';
import { bindWorkflowPanel } from './workflow-panel.js';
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
let requestButtons;
let approvalCards;
let handoffCards;
const pending = new Map();
const $ = (id) => document.getElementById(id);

function readElements() {
  return {
    stop: $('stop'),
    badge: $('tab-badge'),
    title: $('tab-title'),
    origin: $('tab-origin'),
    share: $('share'),
    release: $('release'),
    inspect: $('inspect'),
    outline: $('page-outline'),
    chatShare: $('chat-share'),
    requests: $('requests'),
    reviews: $('reviews'),
    activity: $('activity'),
    notice: $('notice'),
    connect: $('connect'),
    status: $('connection-status'),
    light: $('connection-light'),
    messages: $('messages'),
    chatStatus: $('chat-status'),
    send: $('send'),
    clear: $('clear'),
    prompt: $('prompt'),
    provider: $('provider'),
    model: $('model'),
    key: $('key'),
    endpoint: $('endpoint'),
  };
}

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
      } catch {}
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

function switchPane(selected) {
  for (const tab of tabs) {
    tab.setAttribute('aria-selected', String(tab === selected));
    tab.tabIndex = tab === selected ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = tab !== selected;
  }
}

function bindTabs() {
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => switchPane(tab));
    tab.addEventListener('keydown', (event) => {
      const target = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (!Number.isInteger(target)) return;
      event.preventDefault();
      switchPane(tabs[target]);
      tabs[target].focus();
    });
  }
}

function button(label, handler, className) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  if (className) element.className = className;
  element.addEventListener('click', handler);
  return element;
}

function renderActive(active, own, paused) {
  elements.title.textContent = active?.title ?? 'Open a web page to share it.';
  elements.origin.textContent = active?.origin ?? '';
  elements.badge.textContent = active?.ownerLabel ?? (paused ? 'Stopped' : 'Unshared');
  elements.share.disabled = !active || own;
  elements.share.textContent = active?.owner ? 'Transfer to sidebar' : 'Share with sidebar';
  elements.chatShare.disabled = !active || own;
  elements.chatShare.textContent = own ? 'Tab shared' : active?.owner ? 'Transfer to chat' : 'Share tab';
  elements.chatShare.title = active?.title ?? 'Open a web page to share it.';
  elements.inspect.disabled = !own;
  screenshot?.render(own);
  $('attach').hidden = !active?.owner;
  $('attachments').hidden = !active?.attachments.length;
  $('attachment-names').textContent = active?.attachments.join(', ') ?? '';
  elements.release.hidden = !active?.owner;
  if (!own || snapshotTab !== active?.id) elements.outline.hidden = true;
}

function renderShareRequests(active, requests) {
  $('share-request').hidden = requests.length === 0;
  $('share-request-site').textContent = active
    ? `${active.title} · ${active.origin}`
    : 'Open the web page you want to share.';
  const nextRequests = JSON.stringify([active?.id, active?.owner, requests]);
  if (nextRequests !== requestButtons) {
    requestButtons = nextRequests;
    elements.requests.replaceChildren(
      ...requests.map(({ id, label }) => {
        const labelText = active?.owner && active.owner !== id ? 'Transfer to' : 'Share with';
        const element = button(`${labelText} ${label}`, () => share(id));
        element.disabled = !active;
        return element;
      }),
    );
  }
}

function renderEmbeddedFrames(active, embeds) {
  $('embedded-frames').hidden = !active?.owner || !embeds.length;
  $('embedded-frame-actions').replaceChildren(
    ...embeds.map((frame) => {
      const duplicates = embeds.filter(({ origin }) => frame.origin === origin).length > 1;
      const source = duplicates ? `${frame.origin} (frame ${frame.frameId})` : frame.origin;
      return button(`${frame.shared ? 'Release' : 'Share'} ${source}`, () => shareEmbedded(active.id, frame));
    }),
  );
}

function renderApprovals(approvals) {
  elements.reviews.hidden = approvals.length === 0;
  const nextApprovals = approvals.map(({ id }) => id).join();
  if (nextApprovals !== approvalCards)
    elements.reviews.replaceChildren(
      ...approvals.map(({ id, label, origin, description, preview, points = [] }) => {
        const block = document.createElement('article');
        block.className = 'review';
        const heading = document.createElement('h2');
        heading.textContent = description;
        const details = document.createElement('p');
        details.className = 'secondary';
        details.textContent = `${label} · ${origin}`;
        const actions = document.createElement('div');
        actions.className = 'actions';
        actions.append(
          button('Allow once', () => review(id, true), 'primary'),
          button('Decline', () => review(id, false)),
        );
        block.append(heading, details);
        if (preview && screenshot) block.append(screenshot.approvalPreview(preview, points));
        block.append(actions);
        return block;
      }),
    );
  approvalCards = nextApprovals;
}

function renderHandoffs(active, handoffs) {
  const activeHandoffs = handoffs.filter(({ tabId }) => tabId === active?.id);
  $('handoffs').hidden = !activeHandoffs.length;
  const nextHandoffs = activeHandoffs.map(({ id }) => id).join();
  if (nextHandoffs !== handoffCards)
    $('handoffs').replaceChildren(
      ...activeHandoffs.map(({ id, tabId, origin, label, reason, instructions }) => {
        const request = document.createElement('article');
        request.className = 'review';
        const title = document.createElement('h2');
        title.textContent = 'Your input is needed';
        const site = document.createElement('p');
        site.className = 'secondary';
        site.textContent = `${label} · ${origin}`;
        const details = document.createElement('p');
        details.textContent = instructions || reason;
        const actions = document.createElement('div');
        actions.className = 'actions';
        actions.append(
          button('Resume session', () => send('resume-handoff', { handoffId: id, tabId }).catch(notice), 'primary'),
        );
        request.append(title, site, details, actions);
        return request;
      }),
    );
  handoffCards = nextHandoffs;
}

function renderStatus(next) {
  const { activity, nativeStatus, nativeEnabled } = next;
  elements.activity.replaceChildren(
    ...activity.map(({ at, message }) => {
      const item = document.createElement('li');
      item.textContent = `${new Date(at).toLocaleTimeString()} · ${message}`;
      return item;
    }),
  );
  elements.status.textContent = nativeStatus;
  elements.connect.textContent = nativeEnabled ? 'Disconnect companion' : 'Connect companion';
  elements.connect.disabled = false;
  elements.light.dataset.connected = String(nativeStatus === 'Connected');
  const profile = $('companion-profile');
  if (document.activeElement !== profile && next.companionProfile !== undefined) profile.value = next.companionProfile;
  profile.disabled = nativeEnabled || next.companionProfile === undefined;
  $('save-companion-profile').disabled = profile.disabled;
}

function render(next) {
  view = next;
  const { active, panel, paused, requests, approvals, embeds = [], handoffs = [] } = next;
  renderActive(active, active?.owner === panel, paused);
  renderShareRequests(active, requests);
  renderEmbeddedFrames(active, embeds);
  renderApprovals(approvals);
  renderHandoffs(active, handoffs);
  syncTaskPrompts();
  renderStatus(next);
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

function bindControls() {
  $('share').addEventListener('click', () => share());
  elements.chatShare.addEventListener('click', () => share());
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
      if (files.length > 4 || files.reduce((total, file) => total + file.size, 0) > maxAttachmentBytes) {
        throw new Error('Choose up to four files totaling no more than 6 MiB.');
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
  elements.chatStatus.textContent = 'Waiting for the model…';
  try {
    history = await runAssistant(ports, {
      config,
      prompt,
      history,
      signal,
      call: (name, args) => send('call', { name, args }, signal),
      onText: (text) => message('assistant', text),
      onTool: (name) => {
        elements.chatStatus.textContent = name.replace(/^browser_/, '').replaceAll('_', ' ');
      },
    });
  } catch (error) {
    message('error', signal.aborted ? 'Run stopped.' : error.message);
  } finally {
    currentRun = undefined;
    elements.send.disabled = false;
    syncMessages();
    elements.chatStatus.textContent = config?.model ?? '';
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

/** @param {import('../ports.js').Ports} panelPorts */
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
    withBrowserDeadline(promise, message, milliseconds, {
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    });
  panelWindow = window;
  document = window.document;
  makeId = newId;
  schedule = setTimer;
  elements = readElements();
  tabs = [...document.querySelectorAll('[role="tab"]')];
  bindWorkflowControls(window);
  visualPanel = bindVisualPanel?.({ send, readView });
  bindTabs();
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
