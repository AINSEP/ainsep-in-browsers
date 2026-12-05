// Renders the sidebar markup and stylesheet in headless Chrome for Testing and saves
// PNG screenshots in dark and light colour schemes. CI uploads them for design review.
// The page loads from file://, where Chrome refuses the module script, so no extension
// code runs. Each scene fills the static markup with representative content instead.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { selectTestChromium } from '../../scripts/test-browser.mjs';

const output = resolve(process.argv[2] ?? 'panel-screenshots');
const panelUrl = pathToFileURL(resolve('src/chrome/panel.html')).href;
// A typical side panel width and a laptop-height viewport, captured at 2x for legible review.
const viewport = { width: 360, height: 760, deviceScaleFactor: 2, mobile: false };

async function retry(read, label, attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const value = await read();
      if (value) return value;
    } catch {
      // Chrome is still starting. Try again after a short wait.
    }
    await delay(100); // Poll Chrome's startup files ten times per second.
  }
  throw new Error(`Timed out waiting for ${label}.`);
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

// Page functions below run inside the panel document and must stay self-contained.
function selectView(name) {
  for (const section of document.querySelectorAll('main > section')) section.hidden = section.id !== `pane-${name}`;
  document.getElementById('activity-tab').setAttribute('aria-pressed', String(name === 'activity'));
  for (const tab of ['chat', 'agents']) {
    const button = document.getElementById(`${tab}-tab`);
    button.setAttribute('aria-selected', String(tab === name));
    button.tabIndex = tab === name ? 0 : -1;
  }
}

function setCompanion({ state, status, action }) {
  const icon = document.getElementById('companion-status');
  icon.dataset.state = state;
  const labels = { connected: 'Companion connected', pending: 'Companion connecting', off: 'Companion not connected' };
  icon.setAttribute('aria-label', labels[state]);
  document.getElementById('connection-light').dataset.state = state;
  document.getElementById('connection-status').textContent = status;
  const connect = document.getElementById('connect');
  connect.textContent = action;
  connect.disabled = false;
}

function addChat() {
  const messages = document.getElementById('messages');
  const entry = (role, text) => {
    const row = document.createElement('div');
    row.className = 'message';
    row.dataset.role = role;
    row.textContent = text;
    return row;
  };
  messages.append(
    entry('user', 'Open my notes and tell me what’s next.'),
    entry('assistant', 'Your next task is to review the meeting notes and send feedback.'),
  );
  document.getElementById('model-label').textContent = 'Connected agent (MCP)';
}

function addAgents({ active }) {
  const feed = document.getElementById('agent-feed');
  const template = document.getElementById('agent-template');
  const showList = (list, entries) => {
    for (const entry of entries) {
      const row = document.createElement('li');
      row.textContent = entry;
      list.append(row);
    }
  };
  const clients = [
    ['Notes agent', 'https://example.com · Tab 7', ['Opened example.com', 'Clicked “View notes”']],
    ['Research agent', 'https://example.org · Tab 12', ['Opened example.org', 'Inspected the page']],
  ];
  for (const [name, tab, steps] of clients) {
    const card = template.content.firstElementChild.cloneNode(true);
    card.querySelector('h3').textContent = name;
    card.querySelector('button').setAttribute('aria-label', `Stop ${name}`);
    card.querySelector('.agent-no-tabs').hidden = true;
    showList(card.querySelector('.agent-tabs'), [tab]);
    showList(card.querySelector('.agent-steps'), steps);
    feed.append(card);
  }
  document.getElementById('agents-empty').hidden = true;
  document.getElementById('agents-active').hidden = !active;
  document.getElementById('stop').hidden = !active;
}

function showHeaderTooltip() {
  const button = document.getElementById('companion-status');
  const tooltip = document.getElementById('header-tooltip');
  const { left, width, bottom } = button.getBoundingClientRect();
  tooltip.textContent = button.getAttribute('aria-label');
  tooltip.style.left = `${left + (width - tooltip.offsetWidth) / 2}px`;
  tooltip.style.top = `calc(${bottom}px + var(--ainsep-space-1))`;
  tooltip.dataset.visible = 'true';
}

function showStopSummary() {
  document.getElementById('stop-toast').hidden = false;
  document.getElementById('stop-message').textContent = 'Stopped 2 agents and 1 recording.';
}

function showToast() {
  document.getElementById('notice-message').textContent = 'Choose a model before sending a message.';
  document.getElementById('notice-keys').hidden = false;
  document.getElementById('notice').hidden = false;
}

function addActivity(entries) {
  for (const [time, message] of entries) {
    const item = document.createElement('li');
    const stamp = document.createElement('time');
    stamp.className = 'activity-time';
    stamp.textContent = time;
    const text = document.createElement('span');
    text.textContent = message;
    item.append(stamp, text);
    document.getElementById('activity').append(item);
  }
}

function fillCurrentTab({ title, origin, badge }) {
  document.getElementById('tab-title').textContent = title;
  document.getElementById('tab-origin').textContent = origin;
  document.getElementById('tab-badge').textContent = badge;
  for (const id of ['share', 'inspect', 'capture', 'record-action']) document.getElementById(id).disabled = false;
  for (const id of ['attach', 'release']) document.getElementById(id).hidden = false;
  document.getElementById('agent-settings').open = true;
  document.getElementById('workflow-settings').open = true;
}

const connected = { state: 'connected', status: 'Connected', action: 'Disconnect companion' };
const scenes = {
  idle: [[setCompanion, { state: 'off', status: 'Disconnected', action: 'Connect companion' }]],
  'chat-connected': [[setCompanion, connected], [addChat]],
  'agents-active': [
    [selectView, 'agents'],
    [setCompanion, connected],
    [addAgents, { active: true }],
  ],
  'agents-idle': [
    [selectView, 'agents'],
    [setCompanion, connected],
    [addAgents, { active: false }],
  ],
  'header-tooltip': [[setCompanion, connected], [showHeaderTooltip]],
  'stop-summary': [[setCompanion, connected], [showStopSummary]],
  history: [
    [selectView, 'activity'],
    [
      addActivity,
      [
        ['10:42:08 AM', 'Workspace agent clicked “Save note”'],
        ['10:41:55 AM', 'Tab shared with Workspace agent'],
        ['10:40:12 AM', 'Released example.com'],
      ],
    ],
  ],
  settings: [
    [selectView, 'settings'],
    [setCompanion, connected],
    [fillCurrentTab, { title: 'Example notes', origin: 'https://example.com', badge: 'AINSEP sidebar' }],
  ],
  keys: [[selectView, 'credentials']],
  toast: [[showToast]],
};

async function capture(page, { scene, scheme }) {
  // A query string per capture tells the new document apart from the previous one.
  const search = `?scene=${scene}-${scheme}`;
  await page.send('Page.navigate', { url: panelUrl + search });
  const loaded = `location.search === ${JSON.stringify(search)} && document.readyState === 'complete'`;
  await retry(async () => {
    const { result } = await page.send('Runtime.evaluate', { expression: loaded, returnByValue: true });
    return result.value;
  }, 'the panel document');
  for (const [step, argument] of scenes[scene]) {
    const { exceptionDetails } = await page.send('Runtime.evaluate', {
      expression: `(${step})(${JSON.stringify(argument)})`,
    });
    if (exceptionDetails) throw new Error(`Scene ${scene} failed in ${step.name}: ${exceptionDetails.text}`);
  }
  if (scene === 'header-tooltip') {
    await retry(async () => {
      const { result } = await page.send('Runtime.evaluate', {
        expression: "getComputedStyle(document.getElementById('header-tooltip')).visibility === 'visible'",
        returnByValue: true,
      });
      return result.value;
    }, 'the delayed header tooltip');
  }
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(output, `${scene}-${scheme}.png`), Buffer.from(data, 'base64'));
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
try {
  await mkdir(output, { recursive: true });
  const page = await devtools(profile);
  await page.send('Emulation.setDeviceMetricsOverride', viewport);
  for (const scheme of ['dark', 'light']) {
    // Reduced motion turns off the stylesheet's transitions, so a capture never lands mid-fade.
    const features = [
      { name: 'prefers-color-scheme', value: scheme },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ];
    await page.send('Emulation.setEmulatedMedia', { features });
    for (const scene of Object.keys(scenes)) await capture(page, { scene, scheme });
  }
  page.close();
  console.log(`Saved panel screenshots in ${output}.`);
} finally {
  await stopChrome(chrome);
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
