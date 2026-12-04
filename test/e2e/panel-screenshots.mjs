// Renders the sidebar markup and stylesheet in headless Chrome for Testing and saves
// PNG screenshots in dark and light colour schemes. CI uploads them for design review.
// The page loads from file://, where Chrome refuses the module script, so no extension
// code runs. Each scene fills the static markup with representative content instead.
import { spawn } from 'node:child_process';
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
  const targets = await retry(async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json(), 'targets');
  const page = targets.find((target) => target.type === 'page');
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
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      waiting.set(++id, { done, fail });
      socket.send(JSON.stringify({ id, method, params }));
    });
  return { send, close: () => socket.close() };
}

// Page functions below run inside the panel document and must stay self-contained.
function selectTab(tabId) {
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const selected = tab.id === tabId;
    tab.setAttribute('aria-selected', String(selected));
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
  }
}

function setCompanion({ state, status, action }) {
  document.getElementById('connection-light').dataset.state = state;
  document.getElementById('connection-status').textContent = status;
  const connect = document.getElementById('connect');
  connect.textContent = action;
  connect.disabled = false;
}

function showDriving(label) {
  const bar = document.createElement('section');
  bar.id = 'agent-driving';
  bar.className = 'driving-bar';
  bar.setAttribute('role', 'status');
  const pulse = document.createElement('span');
  pulse.className = 'driving-pulse';
  const text = document.createElement('p');
  text.className = 'driving-label';
  text.textContent = label;
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'stop';
  stop.textContent = 'Stop';
  bar.append(pulse, text, stop);
  document.querySelector('.app-header').after(bar);
}

function showApproval({ title, site }) {
  const card = document.createElement('article');
  card.className = 'review';
  const heading = document.createElement('h2');
  heading.textContent = title;
  const details = document.createElement('p');
  details.className = 'secondary';
  details.textContent = site;
  const actions = document.createElement('div');
  actions.className = 'actions';
  for (const [label, primary] of [
    ['Allow once', true],
    ['Decline', false],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    if (primary) button.className = 'primary';
    actions.append(button);
  }
  card.append(heading, details, actions);
  document.getElementById('reviews').append(card);
  document.getElementById('reviews').hidden = false;
  document.getElementById('task-prompts').hidden = false;
}

function addMessages(messages) {
  for (const [role, text] of messages) {
    const entry = document.createElement('div');
    entry.className = 'message';
    entry.dataset.role = role;
    entry.textContent = text;
    document.getElementById('messages').append(entry);
  }
  document.getElementById('clear').disabled = false;
  document.getElementById('chat-share').textContent = 'Tab shared';
  document.getElementById('chat-status').textContent = 'Model: example-model';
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
  driving: [
    [setCompanion, connected],
    [showDriving, 'An agent is acting on example.com'],
    [showApproval, { title: 'Click “Save note”', site: 'MCP session · https://example.com' }],
    [
      addMessages,
      [
        ['user', 'Which tab is shared?'],
        ['assistant', 'One tab is shared: Example notes on https://example.com.'],
        ['error', 'The model endpoint did not respond.'],
      ],
    ],
  ],
  activity: [
    [setCompanion, connected],
    [selectTab, 'activity-tab'],
    [
      addActivity,
      [
        ['10:42:08 AM', 'MCP session clicked “Save note”'],
        ['10:41:55 AM', 'Tab shared with MCP session'],
        ['10:40:12 AM', 'Companion connected'],
      ],
    ],
  ],
  settings: [
    [setCompanion, { state: 'pending', status: 'Reconnecting…', action: 'Disconnect companion' }],
    [selectTab, 'settings-tab'],
    [fillCurrentTab, { title: 'Example notes', origin: 'https://example.com', badge: 'AINSEP sidebar' }],
  ],
  key: [[selectTab, 'credentials-tab']],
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
    await page.send('Runtime.evaluate', { expression: `(${step})(${JSON.stringify(argument)})` });
  }
  const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(join(output, `${scene}-${scheme}.png`), Buffer.from(data, 'base64'));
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
    await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    for (const scene of Object.keys(scenes)) await capture(page, { scene, scheme });
  }
  page.close();
  console.log(`Saved panel screenshots in ${output}.`);
} finally {
  chrome.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
