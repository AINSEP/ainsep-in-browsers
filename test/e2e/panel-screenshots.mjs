// Renders the sidebar in headless Chrome for Testing and saves PNGs for design review.
// The loopback server serves the markup, sidebar renderers, and SVG sprite from one origin.
// Representative scenes exercise those renderers without a running companion.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sidebarLanguages } from '../../src/core/sidebar-language.js';
import { selectTestChromium } from '../../scripts/test-browser.mjs';

const output = resolve(process.argv[2] ?? 'panel-screenshots');
const panelPath = '/chrome/panel.html';
const previewAssets = new Map([
  [panelPath, 'text/html; charset=utf-8'],
  ['/firefox/panel.html', 'text/html; charset=utf-8'],
  ...sidebarLanguages.map(({ tag }) => [`/core/locales/${tag}.json`, 'application/json']),
  ['/core/panel/panel.css', 'text/css; charset=utf-8'],
  ['/core/panel/icons.svg', 'image/svg+xml'],
]);
// Use the proposal's two panel widths and a laptop-height viewport, captured at 2x.
const viewport = { height: 760, deviceScaleFactor: 2, mobile: false };
// The renderers import each other and the protocol data, so any module under these two layers is served.
const moduleAsset = /^\/(?:core|protocol)(?:\/[\w-]+)+\.js$/; // No dots in a segment, so no traversal.
const normalWidth = 360;
const narrowWidth = 280;

async function servePreview(request, response) {
  const pathname = request.url.split('?')[0];
  const contentType = previewAssets.get(pathname) ?? (moduleAsset.test(pathname) && 'text/javascript; charset=utf-8');
  if (!contentType) {
    response.writeHead(404).end();
    return;
  }
  try {
    const asset = await readFile(resolve('src', '.' + pathname));
    response.writeHead(200, { 'Content-Type': contentType }).end(asset);
  } catch {
    response.writeHead(500).end();
  }
}

async function startPanelServer() {
  const server = createServer(servePreview);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, panelUrl: `http://127.0.0.1:${server.address().port}` };
}

async function retry(read, label, attempts = 100) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      lastError = error;
      // Chrome is still starting. Try again after a short wait.
    }
    await delay(100); // Poll Chrome's startup files ten times per second.
  }
  throw new Error(`Timed out waiting for ${label}.`, { cause: lastError });
}

async function devtools(profile) {
  const [port] = (await retry(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8'), 'Chrome')).split('\n');
  const page = await retry(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return targets.find((target) => target.type === 'page');
  }, 'the page target');
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    socket.onopen = done;
    socket.onerror = () => fail(new Error('Could not attach to the Chrome page.'));
  });
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const reply = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) reply?.fail(new Error(message.error.message));
    else reply?.done(message.result);
  };
  socket.onclose = () => {
    for (const reply of waiting.values()) reply.fail(new Error('Chrome closed the DevTools connection.'));
    waiting.clear();
  };
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      waiting.set(++id, { done, fail });
      socket.send(JSON.stringify({ id, method, params }));
    });
  return { send, close: () => socket.close() };
}

// These fixtures run the sidebar renderers with representative data over the same
// loopback origin as the markup. Browser actions are stubbed and never leave it.
async function prepareScene({ name, language, sample }) {
  const modules = await loadRenderers();
  const $ = (id) => document.getElementById(id);
  const { copy, navigation, preferences, tooltip } = modules;
  copy.resetPanelLanguage(document);
  const settings = {
    ainsepDesktopAlerts: !['settings-alerts-off', 'handoff'].includes(name),
    ainsepLanguage: language,
  };
  await new Promise((changed) => {
    preferences.bindPanelPreferences(window, { get: async () => settings }, { changed, failed: changed });
  });
  const agents = $('agents-tab').getAttribute('aria-label');
  if (document.documentElement.lang !== language || agents !== sample.agents) {
    throw new Error(`The ${language} catalogue did not load`);
  }
  $('companion-install-command').textContent = 'node ainsep.mjs install YOUR_EXTENSION_ID';
  const show = navigation.bindPanelNavigation($, document, {
    storage: { get: async () => ({}) },
    chatEnabled: () => false,
  });
  tooltip.bindHeaderTooltip(window);
  const context = { $, show, modules, name, sample, state: demoState(name) };
  renderDemo(context);
  selectScene(context);
}

async function loadRenderers() {
  const base = '/core/panel/';
  const names = {
    copy: 'panel-copy',
    render: 'panel-render',
    agents: 'panel-agents',
    icons: 'panel-icons',
    tools: 'panel-tab-tools',
    navigation: 'panel-navigation',
    preferences: 'panel-preferences',
    tooltip: 'header-tooltip',
    workflow: 'workflow-panel',
    keys: 'panel-keys',
    picker: 'panel-model-picker',
    transcript: 'panel-transcript',
  };
  return Object.fromEntries(
    await Promise.all(Object.entries(names).map(async ([key, name]) => [key, await import(base + name + '.js')])),
  );
}

function demoState(name) {
  const origin = 'https://cinema.example';
  const agent = 'Cinema agent';
  const owner = { 'settings-unshared': undefined, 'settings-alerts-off': undefined, 'settings-agent': 'agent' };
  const active = { id: 7, title: 'Lantern Cinema', origin, attachments: [], owner: 'sidebar' };
  if (Object.hasOwn(owner, name)) active.owner = owner[name];
  if (active.owner === 'agent') active.ownerLabel = agent;
  const nativeEnabled = !['settings-alerts-off', 'settings-disconnected-firefox'].includes(name);
  const nativeStatus = name === 'settings-connecting' ? 'Connecting…' : nativeEnabled ? 'Connected' : 'Disconnected';
  return {
    panel: 'sidebar',
    active,
    nativeEnabled,
    nativeStatus,
    companionProfile: '',
    alerts: name !== 'handoff',
    approvals: [],
    requests: [],
    handoffs: [],
    tasks: [],
    activity: [],
  };
}

function fillActivity(state) {
  state.activity = [
    { at: Date.UTC(2026, 0, 1, 10, 42, 8), site: 'cinema.example', message: 'Cinema agent clicked “This weekend”' },
    {
      at: Date.UTC(2026, 0, 1, 10, 42, 0),
      site: 'cinema.example',
      copy: { key: 'activityHistoryNavigation' },
    },
    {
      at: Date.UTC(2026, 0, 1, 10, 41, 55),
      site: 'cinema.example',
      copy: { key: 'activityTabShared', values: { origin: 'cinema.example', agent: 'Cinema agent' } },
    },
    {
      at: Date.UTC(2026, 0, 1, 10, 40, 12),
      site: 'notes.example',
      copy: { key: 'activityTabReleased', values: { origin: 'notes.example' } },
    },
  ];
  state.tasks = [
    {
      id: 'history',
      prompt: 'Find Saturday screenings',
      outcome: 'completed',
      tabs: [7],
      steps: [
        { name: 'browser_open', outcome: 'completed' },
        { name: 'browser_read_page', outcome: 'completed' },
        { name: 'browser_find', outcome: 'failed' },
        { name: 'browser_wait', outcome: 'interrupted' },
        { name: 'browser_snapshot', outcome: 'running' },
        { name: 'browser_click', outcome: 'Stopped' },
      ],
      result: 'Found two afternoon screenings at the Lantern.',
    },
  ];
}

function fillRequests(name, state) {
  if (name === 'share-request' || name === 'messages') {
    state.requests.push({ id: 'cinema', label: 'Cinema agent' });
    state.active.owner = undefined;
  }
  if (name === 'handoff' || name === 'messages') {
    state.handoffs.push({
      id: 'handoff',
      tabId: 7,
      origin: state.active.origin,
      label: 'Cinema agent',
      reason: 'login',
      instructions: 'Sign in on the cinema tab to view the seating plan. When you’re finished, click Continue.',
    });
  }
  if (name === 'messages') {
    state.approvals.push({
      id: 'review',
      label: 'Cinema agent',
      origin: state.active.origin,
      description: 'Review screenshot',
    });
  }
}

function demoButton(prependIcon) {
  return (text, handler, { icon, className } = {}) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.onclick = handler ?? null;
    if (className) button.className = className;
    const label = document.createElement('span');
    label.dataset.copyPart = '';
    label.textContent = text;
    button.append(label);
    if (icon) prependIcon(button, icon);
    return button;
  };
}

function renderDemo({ $, modules, name, state }) {
  const { render, agents, icons, tools } = modules;
  const noop = () => {};
  const send = async () => {};
  const elements = render.readElements($);
  const button = demoButton(icons.prependIcon);
  fillRequests(name, state);
  if (name === 'history') fillActivity(state);
  const screenshot = tools.bindScreenshot({ document, send, notice: noop, readView: () => state });
  render.renderTab(state, {
    $,
    document,
    elements,
    button,
    screenshot,
    enableAlerts: noop,
    send,
    share: noop,
    review: noop,
  });
  render.renderStatus(state, { $, document, elements });
  $('task-prompts').hidden = [$('share-request'), $('reviews'), $('handoffs')].every((section) => section.hidden);
  if (
    [
      'agents-active',
      'agents-expanded',
      'agents-picking',
      'agents-picture-refused',
      'agents-colors',
      'handoff',
    ].includes(name)
  )
    addAgents($, agents, { name });
  const noticeKeys = { 'agents-picking': 'pagePickInstruction', 'agents-picture-refused': 'pagePictureUseMenu' };
  if (noticeKeys[name]) {
    $('notice-message').textContent = modules.copy.t(noticeKeys[name]);
    $('notice').hidden = false;
  }
  if (name.startsWith('workflow')) addWorkflows({ $, modules, state, name, button });
  if (name.startsWith('api-keys') || name === 'chat-keys') addKeys({ $, modules, name, button });
}

function demoKeys(name) {
  if (name === 'api-keys-add') return { persistent: false, entries: [] };
  const entry = (id, fields) => ({ id, endpoint: '', storage: 'keychain', ready: true, ...fields });
  return {
    persistent: true,
    defaultId: 'work',
    entries: [
      entry('work', { name: 'Work', provider: 'anthropic', model: 'example-large-model', effort: 'high' }),
      entry('local', { name: 'Local model', provider: 'openai', model: 'example-local-model', storage: 'none' }),
    ],
  };
}

function addKeys({ $, modules, name, button }) {
  const noop = () => {};
  const send = async () => ({});
  const permissions = { request: async () => true };
  const controls = { $, document, permissions, send, button, notice: noop, refresh: noop, saved: noop };
  const keys = demoKeys(name);
  modules.keys.bindKeysPane({ ...controls, confirm: () => true }).render(keys);
  if (name === 'chat-keys') showComposer($, modules, keys);
}

function showComposer($, { picker, copy }, keys) {
  picker.bindModelPicker({ $, document, focus: () => {} }).render(keys);
  $('prompt').disabled = false;
  $('prompt').placeholder = copy.t('chatPrompt');
  $('compose-actions').hidden = false;
  $('chat-add-key').hidden = true;
  $('model-menu').hidden = false;
}

function addAgents($, agents, { name }) {
  const stop = () => {};
  const update = agents.bindAgentFeed($, document, { stop, follow: stop, focusTab: stop, sendPage: stop });
  const cinema = {
    id: 'cinema',
    label: 'Cinema agent',
    color: 'accent',
    acting: true,
    following: name === 'agents-expanded',
    tabs: [
      {
        origin: 'cinema.example',
        tabId: 7,
        icon: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGUlEQVR4nGMwTdr2nxLMMGrAqAGjBgwXAwBQ90wfh/hBvwAAAABJRU5ErkJggg==',
      },
    ],
    steps: ['Opened cinema.example', 'Clicked “This weekend”', { key: 'stepDismiss' }, { key: 'stepStorage' }],
  };
  const notes = {
    id: 'notes',
    label: 'Notes agent with a long display name',
    color: 'amber',
    acting: true,
    tabs: [{ origin: 'a-very-long-site-name-for-a-shared-tab-at-narrow-width.example', tabId: 1817650413 }],
    steps: ['Opened notes.example', 'Clicked “Weekend plans”', 'Inspected the page'],
  };
  const reports = { id: 'reports', label: 'Reports agent', color: 'green' };
  let cards = name === 'handoff' ? [cinema] : [cinema, notes];
  if (name === 'agents-colors') {
    cards = [cinema, notes, reports].map((agent) => ({ ...agent, acting: false, tabs: [], steps: [] }));
  }
  update(cards, name === 'handoff' ? [{ tabId: 7 }] : []);
  agents.renderStopButton($('stop'), { agents: true });
}

function demoWorkflows(origin, name) {
  const pageCheck = {
    id: 'check',
    kind: 'check',
    name: 'Matinee tickets',
    origin,
    path: '/weekend',
    phrase: 'Tickets available',
    minutes: 1440,
    outcome: { matched: true, copy: { key: 'phraseFound' } },
  };
  const recipe = {
    id: 'recipe',
    kind: 'recipe',
    name: 'Find screenings',
    origin,
    path: '/weekend',
    steps: [{ action: 'type', label: 'Cinema location' }],
    outcome: { copy: { key: 'workflowCompletedSteps', values: { count: 1 } } },
  };
  return {
    items: name === 'workflow-replay' || name === 'workflow-recipe' ? [recipe] : [pageCheck],
    running: [],
    recording: name === 'workflow-recording' ? { count: 2 } : undefined,
  };
}

function addWorkflows({ $, modules, state, name, button }) {
  const options = {
    document,
    button,
    makeOption: (text, value) => new Option(text, value),
    readForm: (form) => Object.fromEntries(new FormData(form)),
    confirm: () => true,
    send: async () => ({}),
    notice: () => {},
    readView: () => state,
  };
  state.workflows = demoWorkflows(state.active.origin, name);
  modules.workflow.bindWorkflowPanel(options).render(state);
  const editor = {
    'workflow-prompt': '#new-shortcut',
    'workflow-check': '#new-check summary',
    'workflow-edit': '.edit-workflow',
    'workflow-recipe': '.edit-workflow',
    'workflow-replay': '.run-workflow',
  }[name];
  if (editor) document.querySelector(editor).click();
  if (name === 'workflow-recording') $('workflow-name').value = 'Find screenings';
}

function setVisual($, name, copy) {
  const visual = $('visual-recording');
  visual.open = true;
  const ready = name === 'visual-ready';
  const recording = name === 'visual-recording';
  $('visual-start').hidden = recording;
  $('visual-start').disabled = recording;
  if (ready) copy.setPanelText($('visual-start'), 'recordAnotherClip');
  $('visual-result').hidden = !ready;
  $('visual-options').hidden = recording;
  for (const field of $('visual-options').querySelectorAll('input')) field.disabled = false;
  $('visual-stop').hidden = !recording;
  for (const id of ['visual-preview', 'visual-download', 'visual-download-gif', 'visual-discard'])
    $(id).hidden = !ready;
  if (ready) {
    const frame = document.createElement('canvas');
    frame.width = 320;
    frame.height = 180;
    const paint = frame.getContext('2d');
    paint.fillStyle = '#151311';
    paint.fillRect(0, 0, frame.width, frame.height);
    paint.fillStyle = '#d9b145';
    paint.font = '600 22px system-ui';
    paint.fillText('Lantern Cinema', 26, 42);
    $('visual-preview').poster = frame.toDataURL();
  }
  const statuses = {
    'visual-idle': 'visualReady',
    'visual-recording': 'visualRecordingLocal',
    'visual-ready': 'visualReadyToDownload',
    'visual-error': 'activeTabChanged',
  };
  copy.setPanelText($('visual-status'), statuses[name], { origin: 'https://cinema.example', count: 2 });
  $('visual-status').dataset.recording = String(recording);
  $('visual-status').toggleAttribute('data-error', name === 'visual-error');
  // The ready card includes both the recording options and the result controls below the preview.
  visual.scrollIntoView({ block: ready ? 'start' : 'center' });
}

function showMessages($, name) {
  $('stop-toast').hidden = false;
  $('stop-message').textContent = 'Stopped 2 agents and 1 recording.';
  if (name !== 'messages') return;
  $('notice').hidden = false;
  $('notice-message').textContent = 'AINSEP restarted. Share the tab again.';
  $('browser-status-error').hidden = false;
  $('browser-status-message').textContent = 'The browser window did not respond.';
}

function showEditor($, name) {
  const id = {
    'workflow-check': 'check-form',
    'workflow-edit': 'shortcut-editor',
    'workflow-recipe': 'shortcut-editor',
    'workflow-replay': 'replay-form',
  }[name];
  if (!id) return;
  const form = $(id);
  form.scrollIntoView({ block: 'nearest' });
  const { bottom } = form.getBoundingClientRect();
  if (bottom > window.innerHeight + 1) throw new Error(`The ${name} editor does not fit in the screenshot`);
}

function showAgentReplies($, modules) {
  showComposer($, modules, demoKeys('api-keys'));
  const messages = $('messages');
  const append = (entry) => modules.transcript.appendChatEntry(messages, document, entry);
  append({ role: 'user', text: 'Can you compare the available screenings?' });
  append({ role: 'assistant', agent: 'Cinema agent', agentColor: 'accent', text: 'There are two evening screenings.' });
  append({
    role: 'assistant',
    agent: 'Programme and accessibility information agent',
    agentColor: 'amber',
    text: 'Both screenings have step-free access.',
  });
  append({
    role: 'assistant',
    agent: 'Booking agent',
    agentColor: 'green',
    text: 'The later screening has more seats available.',
  });
  const tiles = [...messages.querySelectorAll('.agent-avatar')];
  const tints = new Set(tiles.map((tile) => getComputedStyle(tile).backgroundColor));
  if (tints.size !== tiles.length || tiles.length !== 3) throw new Error('The agent reply tints are missing.');
  for (const tile of tiles) {
    const { width, height } = tile.getBoundingClientRect();
    const { borderRadius } = getComputedStyle(tile);
    const glyph = tile.querySelector('svg').getBoundingClientRect();
    if (width !== 25 || height !== 25 || borderRadius !== '7px' || glyph.width !== 15 || glyph.height !== 15) {
      throw new Error('An agent reply tile does not match its design dimensions.');
    }
  }
}

function selectScene({ $, name, show, modules }) {
  const view = {
    history: 'activity',
    'chat-disabled': 'chat',
    'chat-keys': 'chat',
    'chat-agent-replies': 'chat',
    'api-keys': 'keys',
    'api-keys-add': 'keys',
  };
  if (name.startsWith('settings') || name.startsWith('visual') || name === 'appearance') show('settings', false);
  else if (name.startsWith('workflow')) {
    show('workflows', false);
    showEditor($, name);
  } else if (view[name]) show(view[name], false);

  if (name.startsWith('visual')) setVisual($, name, modules.copy);
  const decorate = {
    'chat-agent-replies': () => showAgentReplies($, modules),
    appearance: () => $('appearance-heading').closest('section').scrollIntoView({ block: 'center' }),
    history: () => {
      $('task-history').querySelector('details').open = true;
    },
  };
  decorate[name]?.();
  if (name === 'stop-summary' || name === 'messages') showMessages($, name);
}

function emptyIcons() {
  return [...document.querySelectorAll('svg')].flatMap((icon) => {
    if (!icon.checkVisibility() || !icon.getBoundingClientRect().width) return [];
    const artwork = icon.querySelector('use') ?? icon;
    const box = artwork.getBBox();
    return box.width && box.height ? [] : [`Missing artwork: ${artwork.getAttribute('href') ?? icon.outerHTML}`];
  });
}

function clippedButtons() {
  const width = document.documentElement.clientWidth;
  return [...document.querySelectorAll('button')].flatMap((button) => {
    if (!button.checkVisibility()) return [];
    const box = button.getBoundingClientRect();
    const caption = button.querySelector('[data-copy-part], .agent-tab-number');
    return buttonOverflow(box, { caption, width, label: button.id || button.textContent.trim() });
  });
}

function buttonOverflow(box, { caption, width, label }) {
  const text = caption?.getBoundingClientRect();
  const outsideButton = text && (text.left < box.left - 1 || text.right > box.right + 1);
  const clipped = caption && caption.scrollWidth > caption.clientWidth + 1;
  return box.right > width || box.left < 0 || outsideButton || clipped ? [`Clipped button: ${label}`] : [];
}

function clippedFields() {
  return [...document.querySelectorAll('label, summary, select')].flatMap((control) => {
    if (!control.checkVisibility() || control.closest('.sr-only') || control.scrollWidth <= control.clientWidth + 1)
      return [];
    return [`Clipped field or disclosure: ${control.id || control.textContent.trim()}`];
  });
}

function companionLayout() {
  const card = document.querySelector('.companion[data-disconnected="true"]');
  if (!card?.checkVisibility()) return [];
  const box = (selector) => card.querySelector(selector).getBoundingClientRect();
  const heading = box('h3');
  const state = box('.companion-state');
  const lead = box('.companion-lead');
  const action = box('#connect');
  const overlap = heading.right > state.left || heading.top >= state.bottom || state.top >= heading.bottom;
  const order = Math.max(heading.bottom, state.bottom) > lead.top || lead.bottom > action.top;
  const width = Math.abs(lead.width - action.width);
  // Allow for fractional layout pixels when comparing two boxes that span the same columns.
  if (overlap || order || width > 1) return ['The disconnected Companion layout does not fit'];
  return [];
}

function agentTileLayout(scene) {
  if (scene !== 'agents-colors') return [];
  const icons = [...document.querySelectorAll('.agent-avatar')].slice(0, 3);
  const styles = icons.map((icon) => getComputedStyle(icon));
  const colors = new Set(styles.map(({ color }) => color));
  const tints = new Set(styles.map(({ backgroundColor }) => backgroundColor));
  if (colors.size !== 3 || tints.size !== 3) return ['Expected three distinct agent tile colors'];
  return styles.flatMap(({ width, height, borderRadius }) =>
    width === '36px' && height === '36px' && borderRadius === '10px' ? [] : ['Incorrect agent tile dimensions'],
  );
}

function clippedOptions() {
  const measure = document.createElement('canvas').getContext('2d');
  return [...document.querySelectorAll('select')].flatMap((select) => {
    if (!select.checkVisibility()) return [];
    const style = getComputedStyle(select);
    measure.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const room = select.clientWidth - parseFloat(style.paddingInlineStart) - parseFloat(style.paddingInlineEnd);
    const crowded = [...select.options].find((option) => measure.measureText(option.text).width > room + 1);
    return crowded ? [`Clipped option: ${crowded.text}`] : [];
  });
}

const scenes = [
  'agents-empty',
  'agents-active',
  'agents-expanded',
  'agents-picking',
  'agents-picture-refused',
  'agents-colors',
  'chat-disabled',
  'chat-keys',
  'chat-agent-replies',
  'header-tooltip',
  'tab-tooltip',
  'stop-summary',
  'history',
  'settings',
  'settings-connecting',
  'settings-alerts-off',
  'settings-unshared',
  'settings-agent',
  'settings-firefox',
  'settings-disconnected-firefox',
  'appearance',
  'api-keys',
  'api-keys-add',
  'visual-idle',
  'visual-recording',
  'visual-ready',
  'visual-error',
  'share-request',
  'handoff',
  'messages',
  'workflows',
  'workflow-prompt',
  'workflow-check',
  'workflow-edit',
  'workflow-recipe',
  'workflow-replay',
  'workflow-recording',
];

// The scene page rebuilds these from their source text, so each one is listed.
const sceneSource = [
  loadRenderers,
  prepareScene,
  demoState,
  fillActivity,
  fillRequests,
  demoButton,
  demoKeys,
  addKeys,
  showComposer,
  renderDemo,
  addAgents,
  demoWorkflows,
  addWorkflows,
  setVisual,
  showMessages,
  showEditor,
  showAgentReplies,
  selectScene,
].join('\n');

async function capture(page, panelUrl, { scene, theme, width, language, sample, screenshots }) {
  // A query string per capture tells the new document apart from the previous one.
  const suffix = language === 'en' ? '' : `-${language}`;
  const search = `?scene=${scene}-${theme}-${width}${suffix}`;
  const path = scene.endsWith('-firefox') ? '/firefox/panel.html' : panelPath;
  await page.send('Page.navigate', { url: panelUrl + path + search });
  const loaded = `location.search === ${JSON.stringify(search)} && document.readyState === 'complete'`;
  await retry(async () => {
    const { result } = await page.send('Runtime.evaluate', { expression: loaded, returnByValue: true });
    return result.value;
  }, 'the panel document');
  const { exceptionDetails } = await page.send('Runtime.evaluate', {
    expression: `(async () => { ${sceneSource} await prepareScene(${JSON.stringify({ name: scene, language, sample })}); })()`,
    awaitPromise: true,
  });
  if (exceptionDetails)
    throw new Error(`Scene ${scene}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  if (scene.endsWith('-tooltip')) await hoverTooltip(page, scene);
  await retry(async () => {
    const { result } = await page.send('Runtime.evaluate', {
      expression: `(() => {
        ${buttonOverflow}
        return [
          ...(${emptyIcons})(), ...(${clippedButtons})(), ...(${clippedFields})(), ...(${clippedOptions})(),
          ...(${companionLayout})(), ...(${agentTileLayout})(${JSON.stringify(scene)}),
        ];
      })()`,
      returnByValue: true,
    });
    if (result.value.length) throw new Error(`Scene validation failed in ${search}: ${result.value.join(', ')}`);
    return true;
  }, 'visible SVG artwork');
  if (screenshots) {
    const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(output, `${scene}-${theme}-${width}${suffix}.png`), Buffer.from(data, 'base64'));
  }
}

async function hoverTooltip(page, scene) {
  const target = scene === 'header-tooltip' ? 'companion-status' : 'agents-tab';
  // Exercise the delayed hover handler on the intended element. The real pointer
  // stays outside the controls while the headless viewport changes between scenes.
  await page.send('Runtime.evaluate', {
    expression: `document.getElementById('${target}').dispatchEvent(new PointerEvent('pointerenter'))`,
  });
  await retry(async () => {
    const { result } = await page.send('Runtime.evaluate', {
      expression: `(() => {
        const tooltip = document.getElementById('header-tooltip');
        const target = document.getElementById('${target}');
        return getComputedStyle(tooltip).visibility === 'visible'
          && tooltip.textContent === target.getAttribute('aria-label')
          && tooltip.getBoundingClientRect().top >= target.getBoundingClientRect().bottom;
      })()`,
      returnByValue: true,
    });
    return result.value;
  }, 'the delayed tooltip anchored to its control');
}

const sidebarDesignScenes = [
  'history',
  'agents-colors',
  'chat-agent-replies',
  'settings-alerts-off',
  'settings-disconnected-firefox',
];
const translatedScenes = [
  ...sidebarDesignScenes,
  'agents-active',
  'settings',
  'settings-agent',
  'api-keys',
  'api-keys-add',
  'appearance',
  'visual-idle',
  'visual-ready',
  'handoff',
  'workflow-check',
  'workflow-recipe',
];
const screenshotLanguages = new Set(['de', 'ja', 'th']);
const longestCompanionCopy = new Set(['fr', 'hi', 'pt-BR', 'sw', 'vi']);

async function captureViewport(page, panelUrl, { width, theme, language = 'en' }) {
  await page.send('Emulation.setDeviceMetricsOverride', { ...viewport, width });
  await page.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: theme },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  });
  const catalogue = JSON.parse(await readFile(`src/core/locales/${language}.json`, 'utf8'));
  const sample = { agents: catalogue.agents };
  const sceneList =
    language === 'en'
      ? scenes
      : theme === 'light' || screenshotLanguages.has(language)
        ? translatedScenes
        : sidebarDesignScenes;
  for (const scene of sceneList) {
    const screenshots =
      language === 'en' ||
      screenshotLanguages.has(language) ||
      (longestCompanionCopy.has(language) && sidebarDesignScenes.includes(scene));
    await capture(page, panelUrl, { scene, theme, width, language, sample, screenshots });
  }
}

async function captureAll(page, panelUrl) {
  for (const theme of ['dark', 'light']) {
    await captureViewport(page, panelUrl, { width: normalWidth, theme });
    await captureViewport(page, panelUrl, { width: narrowWidth, theme });
    for (const { tag } of sidebarLanguages.slice(1)) {
      await captureViewport(page, panelUrl, { width: narrowWidth, theme, language: tag });
    }
  }
}

// Wait for Chrome to exit before deleting its profile, and force it if it lingers.
async function stopChrome(browser) {
  if (browser.exitCode !== null || browser.signalCode !== null) return;
  const exited = once(browser, 'exit');
  browser.kill();
  const timer = setTimeout(() => browser.kill('SIGKILL'), 5000); // Allow five seconds for a clean shutdown.
  await exited;
  clearTimeout(timer);
}

const profile = await mkdtemp(join(tmpdir(), 'ainsep-panel-shots-'));
const chrome = spawn(
  await selectTestChromium(),
  [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    // Chrome refuses to start its sandbox as root, which is how CI containers often run.
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    'about:blank',
  ],
  { stdio: 'ignore' },
);
const { server, panelUrl } = await startPanelServer();
try {
  await mkdir(output, { recursive: true });
  const page = await devtools(profile);
  await page.send('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
  await captureAll(page, panelUrl);
  page.close();
  console.log(`Saved panel screenshots in ${output}.`);
} finally {
  server.close();
  await stopChrome(chrome);
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
