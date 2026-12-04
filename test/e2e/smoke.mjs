import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { installPlan } from '../../src/companion/install.mjs';
import { encodeMessage, readMessages } from '../../src/companion/wire.mjs';
import { platformTools } from '../../src/protocol/capabilities.js';
import { appendProbeSource, selectTestChromium } from '../../scripts/test-browser.mjs';

const executable = await selectTestChromium();
const coverageFile = process.env.AINSEP_CHROME_COVERAGE;

async function retry(fn, description, attempts = 120) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { const value = await fn(); if (value) return value; } catch (error) { lastError = error; }
    await delay(125);
  }
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError });
}

function bindDevToolsSocket(socket) {
  let count = 0;
  const pending = new Map();
  const errors = [];
  socket.addEventListener('message', (event) => {
    const response = JSON.parse(event.data);
    if (response.method === 'Runtime.exceptionThrown') {
      const detail = response.params.exceptionDetails;
      errors.push(detail.exception?.description ?? detail.text);
    }
    const task = pending.get(response.id);
    if (!task) return;
    pending.delete(response.id);
    if (response.error) task.reject(new Error(response.error.message));
    else task.resolve(response.result);
  });
  socket.addEventListener('close', () => {
    for (const resolver of pending.values()) resolver.reject(new Error('Chrome disconnected.'));
    pending.clear();
  });
  const send = (method, params = {}, sessionId) => {
    const id = ++count;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome did not answer ${method} in 25 seconds.`));
      }, 25_000);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  };
  return { send, errors };
}

function bindCoverageRecorder(send, profiling) {
  let coverageWritten = false;
  return async function recordCoverage() {
    if (coverageWritten || !profiling.size) return;
    const contexts = [];
    const missingContexts = [];
    const probeNames = new Set(['operateOnDocument', 'frameGeometry', 'observeVisualPointer']);
    let unmappedScripts = 0;
    for (const [sessionId, label] of profiling) {
      try {
        const { result } = await send('Profiler.takePreciseCoverage', {}, sessionId);
        const scripts = result.filter(({ url }) => url.startsWith('chrome-extension://'));
        const anonymous = result.filter(({ url }) => !url);
        unmappedScripts += anonymous.length;
        const probes = label === 'Loopback fixture' ? anonymous.filter(({ functions }) =>
          functions.some(({ functionName }) => probeNames.has(functionName))) : [];
        for (const probe of probes) {
          const source = await send('Debugger.getScriptSource', { scriptId: probe.scriptId }, sessionId).catch(() => undefined);
          appendProbeSource(scripts, probe, source);
        }
        contexts.push({ label, scripts });
      } catch (error) {
        missingContexts.push(`${label}: ${error.message}`);
      }
    }
    await writeFile(coverageFile, JSON.stringify({ contexts, missingContexts, unmappedScripts }));
    coverageWritten = true;
  };
}

async function devtools(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const { send, errors } = bindDevToolsSocket(socket);
  const profiling = new Map();
  const attach = async (targetId, label) => {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId);
    if (coverageFile && label) {
      await send('Profiler.enable', {}, sessionId);
      if (label === 'Loopback fixture') await send('Debugger.enable', {}, sessionId);
      await send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }, sessionId);
      profiling.set(sessionId, label);
    }
    const evaluate = async (expression, userGesture = false) => {
      const response = await send('Runtime.evaluate', { expression, userGesture, awaitPromise: true, returnByValue: true }, sessionId);
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
      return response.result.value;
    };
    evaluate.command = (method, params) => send(method, params, sessionId);
    return evaluate;
  };
  const recordCoverage = bindCoverageRecorder(send, profiling);
  return { send, attach, errors, recordCoverage, close: () => socket.close() };
}

const directory = await realpath(await mkdtemp('/tmp/ainsep-chrome-'));
const profile = directory + '/profile';
const extension = directory + '/extension';
await cp(process.env.AINSEP_EXTENSION_DIR ?? fileURLToPath(new URL('../../dist/chrome', import.meta.url)), extension, { recursive: true });
// The isolated fixture has a pre-granted origin. Real users get Chrome's permission dialog.
const manifest = JSON.parse(await readFile(extension + '/manifest.json', 'utf8'));
// Chrome derives an unpacked extension's ID from its path. Some Chromium builds run
// component extensions whose workers are also named background.js, so match by ID.
const identity = manifest.key ? Buffer.from(manifest.key, 'base64') : extension;
const unpackedId = [...createHash('sha256').update(identity).digest('hex').slice(0, 32)]
  .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
manifest.host_permissions = ['http://127.0.0.1/*'];
await writeFile(extension + '/manifest.json', JSON.stringify(manifest));
const embeddedFixture = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><title>Peer Frame</title><button onclick="parent.postMessage({pressed:true,trusted:event.isTrusted}, '*')">Peer frame button</button>
    <p>${request.url === '/replacement' ? 'Replacement peer page' : 'Peer frame text'}</p>`);
});
embeddedFixture.listen(0, '127.0.0.1');
await once(embeddedFixture, 'listening');
const peer = `http://127.0.0.1:${embeddedFixture.address().port}`;
function respondToMockChat(request, response) {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk) => { body += chunk; });
  request.on('end', () => {
    const last = JSON.parse(body).messages.at(-1);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: last.role === 'tool'
      ? { content: JSON.parse(last.content).tabs.length === 1 ? 'One tab is shared.' : 'Unexpected observation.' }
      : { tool_calls: [{ id: 'fixture-tool', type: 'function', function: { name: 'browser_list_tabs', arguments: '{}' } }] } }] }));
  });
}

function respondWithFullPageFixture(request, response) {
  const variant = request.url.split('/').at(-1);
  const styles = {
    fixed: '#control { position: fixed; }',
    sticky: '#control { position: sticky; top: 0; }',
    animated: '@keyframes move { to { transform: translateY(100px); } } #offscreen-secret { animation: move 1s infinite alternate; }',
  };
  response.end(`<!doctype html><title>Full-page capture fixture</title>
      <style>
        body { margin: 0; min-height: 2100px; background: white; }
        #offscreen-secret, #control { position: absolute; top: 1430px; width: 150px; height: 75px; box-sizing: border-box; }
        #offscreen-secret { left: 40px; background: rgb(255, 0, 0); }
        #control { left: 240px; background: rgb(0, 0, 255); }
        ${styles[variant] ?? ''}
      </style>
      <input id="offscreen-secret" type="password" value="fixture-secret">
      <div id="control"></div>
      ${variant === 'changing' ? `<script>
        const field = document.querySelector('#offscreen-secret');
        setInterval(() => { field.style.top = field.style.top === '1570px' ? '1430px' : '1570px'; }, 10);
      </script>` : ''}`);
}

function respondWithMainFixture(request, response) {
  const backdrop = request.url === '/after-recording' ? 'rgb(0,0,255)'
    : request.url === '/continued-recording' ? 'rgb(0,255,0)' : 'white';
  response.end(`<!doctype html><title>Ainsep fixture</title><style>body {background: ${backdrop}}</style>
    <h1>Test page</h1>
    <button onclick="document.querySelector('output').textContent = 'Saved'">Save note</button>
    <button id="review-order" aria-label="Review order" onclick="this.dataset.clicked = 'yes'"><span aria-hidden="true">Pay</span> now</button>
    <label>Email <input type="email"></label><label>Password <input type="password" value="example-secret"></label>
    <label>Attachment <input type="file"></label>
    <label>Team <select><option>Design</option><option>Engineering</option></select></label>
    <output>Ready</output><iframe src="/frame"></iframe>
    <iframe id="peer-frame" src="${peer}" style="width:155px;height:70px"></iframe>
    <label>Use saved preference <input type="checkbox"></label>
    <button id="hover-marker" onmouseover="if(event.isTrusted)this.dataset.over='yes'"
      onclick="if(event.isTrusted)this.dataset.click='yes'" ondblclick="if(event.isTrusted)this.dataset.double='yes'"
      oncontextmenu="event.preventDefault();if(event.isTrusted)this.dataset.right='yes'">Hover marker</button>
    <div style="display:flex;gap:45px;margin:8px">
      <div draggable="true" style="padding:10px;background:#ddd" aria-label="Card"
        ondragstart="event.dataTransfer.setData('text/plain','card')">Card</div>
      <div id="drop-marker" role="button" aria-label="Drop marker" style="padding:10px;background:#ccc"
        ondragover="event.preventDefault()" ondrop="event.preventDefault();if(event.isTrusted)this.dataset.drop=event.dataTransfer.getData('text/plain')">Drop marker</div>
    </div>
    <section id="scroll-area" style="height:100px;overflow:auto"><button>Scroll marker</button><div style="height:400px"></div></section>
    <div id="open-shadow"></div><div id="closed-shadow"></div>
    <script>
      const shadow = document.querySelector('#open-shadow').attachShadow({mode:'open'});
      shadow.innerHTML = '<span id="note-label" hidden>Shadow action</span><button aria-labelledby="note-label">Apply</button><label>Shadow entry <input></label>';
      shadow.querySelector('button').addEventListener('click', e => { if (e.isTrusted) document.body.dataset.shadow = 'trusted'; });
      document.querySelector('#closed-shadow').attachShadow({mode:'closed'}).innerHTML = '<input value="closed fixture input">';
      addEventListener('message', e => {
        if (e.origin === ${JSON.stringify(peer)} && e.data?.pressed) document.body.dataset.peer = e.data.trusted ? 'trusted' : 'clicked';
      });
    </script>`);
}

const fixture = http.createServer((request, response) => {
  if (request.url === '/mock/chat/completions' && request.method === 'POST') {
    respondToMockChat(request, response);
    return;
  }
  if (request.url === '/fixture-download') {
    response.writeHead(200, {'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=ainsep-fixture.txt'});
    response.end('Ainsep controlled fixture bytes');
    return;
  }
  if (request.url.startsWith('/fixture-missing')) {
    response.writeHead(404, {'Content-Type': 'text/plain'});
    response.end('Not present');
    return;
  }
  if (request.url === '/fixture-redirect') {
    response.writeHead(302, { Location: `http://localhost:${fixture.address().port}/` });
    response.end();
    return;
  }
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  if (request.url.startsWith('/full-page-capture/')) {
    respondWithFullPageFixture(request, response);
    return;
  }
  if (request.url === '/frame') {
    response.end('<button>Inside frame</button>');
    return;
  }
  respondWithMainFixture(request, response);
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const web = `http://127.0.0.1:${fixture.address().port}`;
const chromeArgs = [
  ...(process.env.AINSEP_CHROME_VISIBLE === '1' ? [] : ['--headless=new']),
  '--disable-gpu', '--enable-logging=stderr', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
  '--disable-background-networking', '--disable-background-timer-throttling', '--disable-component-update', '--disable-sync', '--no-default-browser-check', '--no-proxy-server',
  '--renderer-process-limit=4',
  // Chrome refuses to start its sandbox as root, which is how CI containers often run.
  ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
  // Linux scrollbars take layout space, which full-page capture rightly refuses. macOS overlays them.
  ...(process.platform === 'linux' ? ['--hide-scrollbars'] : []),
  `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
];
let logs = '';
function startChrome(initialUrl) {
  const browser = spawn(executable, [...chromeArgs, initialUrl], { stdio: ['ignore', 'ignore', 'pipe'] });
  browser.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-5000); });
  return browser;
}

async function stopChrome(browser) {
  if (browser.exitCode !== null || browser.signalCode !== null) return;
  const exited = once(browser, 'exit');
  browser.kill();
  const forceExit = setTimeout(() => { browser.kill('SIGKILL'); }, 3000).unref();
  try { await exited; } finally { clearTimeout(forceExit); }
}

async function clickFixtureButton(page, selector) {
  const point = await page(`(() => {
    const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  await page.command('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
  await page.command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
}

async function verifyManualCaption({ run, panel, page, ref }) {
  const selector = "document.querySelector('#review-order')";
  const message = /Complete this action manually/;
  assert.match((await run('browser_click', { ref })).error, message);
  assert.match((await run('browser_click', { ref, gesture: 'click' })).error, message);
  assert.equal(await page(`${selector}.dataset.clicked`), undefined);

  await page(`${selector}.textContent = 'View details'`);
  const pending = run('browser_click', { ref });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Review order')"), 'caption change approval');
  await page(`${selector}.textContent = 'Place order'`);
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.match((await pending).error, message);
  assert.equal(await page(`${selector}.dataset.clicked`), undefined);
}

let chrome = startChrome('about:blank');
let client;
let mcp;
const deadline = setTimeout(() => { chrome.kill(); mcp?.kill(); fixture.close(); embeddedFixture.close(); }, 240_000).unref();
try {
  const [port, endpoint] = (await retry(() => readFile(profile + '/DevToolsActivePort', 'utf8'), 'Chrome', 960)).trim().split('\n');
  client = await devtools(`ws://127.0.0.1:${port}${endpoint}`);
  const target = async (predicate) => {
    const { targetInfos } = await client.send('Target.getTargets');
    return targetInfos.find(predicate);
  };
  const fixtureTarget = await retry(() => target((entry) => entry.type === 'page' && entry.url === 'about:blank'), 'the blank Chrome startup tab');
  await client.send('Target.activateTarget', { targetId: fixtureTarget.targetId });
  const page = await client.attach(fixtureTarget.targetId, 'Loopback fixture');
  await page.command('Page.enable');
  await retry(async () => {
    try {
      const navigation = await page.command('Page.navigate', { url: web });
      assert.equal(navigation.errorText, undefined, navigation.errorText);
      return await retry(() => page("document.title === 'Ainsep fixture' && document.readyState === 'complete'"), 'loopback fixture document', 32);
    } catch (error) {
      await page.command('Page.stopLoading').catch(() => {});
      throw error;
    }
  }, 'navigation to the loopback fixture', 3);
  const worker = await retry(() => target((entry) => entry.type === 'service_worker' && entry.url === `chrome-extension://${unpackedId}/${manifest.background.service_worker}`), 'Ainsep service worker');
  if (coverageFile) await client.attach(worker.targetId, 'Extension service worker');
  const panelUrl = `chrome-extension://${unpackedId}/${manifest.side_panel.default_path}`;
  const { targetId } = await client.send('Target.createTarget', { url: coverageFile ? 'about:blank' : panelUrl, background: true });
  const panel = await client.attach(targetId, 'Extension sidebar');
  if (coverageFile) await panel.command('Page.navigate', { url: panelUrl });
  await retry(() => panel(`(async () => {
    const fixture = (await chrome.tabs.query({})).find(tab => tab.url === ${JSON.stringify(web + '/')});
    if (!fixture) return false;
    await chrome.tabs.update(fixture.id, { active: true });
    return true;
  })()`), 'activate the loopback fixture through Chrome tabs');
  await retry(() => panel(`(async () => {
    const title = document.querySelector('#tab-title')?.textContent;
    if (title === 'Ainsep fixture') return true;
    const notice = document.querySelector('#notice')?.textContent;
    const active = await chrome.tabs.query({ active: true });
    throw new Error(JSON.stringify({ title, notice, active: active.map(tab => ({ title: tab.title, url: tab.url })) }));
  })()`), 'current tab in the sidebar');
  assert.equal(await panel(`!document.querySelector('#pane-chat').hidden
    && document.querySelector('#pane-settings').hidden && document.querySelector('#pane-credentials').hidden
    && document.querySelector('#chat-tab').getAttribute('aria-selected') === 'true'`), true);
  await panel("document.querySelector('#chat-share').click()", true);
  await retry(() => panel(`(() => {
    const notice = document.querySelector('#notice').textContent;
    if (notice) throw new Error(notice);
    return document.querySelector('#tab-badge').textContent === 'Ainsep sidebar';
  })()`), 'tab share');
  await panel("document.querySelector('#settings-tab').click()");
  assert.equal(await panel("!document.querySelector('#pane-settings').hidden && document.querySelector('#pane-chat').hidden"), true);
  await panel("document.querySelector('#inspect').click()");
  await retry(() => panel("document.querySelector('#elements').textContent.includes('Inside frame')"), 'same-origin frame snapshot');
  const rendered = await panel("document.querySelector('#elements').textContent");
  assert.match(rendered, /Save note/);
  assert.match(rendered, /Sensitive field/);
  assert.match(rendered, /Shadow action/);
  assert.doesNotMatch(rendered, /Peer frame button|closed fixture input/);
  assert.doesNotMatch(rendered, /example-secret/);
  await panel("document.querySelector('#credentials-tab').click()");
  assert.equal(await panel(`!document.querySelector('#pane-credentials').hidden
    && document.querySelector('#pane-settings').hidden && document.querySelector('#key').type === 'password'`), true);
  await panel(`(() => {
    document.querySelector('#endpoint').value = ${JSON.stringify(web + '/mock/chat/completions')};
    document.querySelector('#model').value = 'fixture';
    document.querySelector('#model-form').requestSubmit();
  })()`, true);
  await retry(() => panel(`!document.querySelector('#pane-chat').hidden && document.querySelector('#pane-credentials').hidden
    && document.querySelector('#chat-status').textContent === 'Model: fixture'`), 'model configuration and return to Chat');
  await panel(`(() => {
    document.querySelector('#prompt').value = 'Which tab is shared?';
    document.querySelector('#prompt-form').requestSubmit();
  })()`);
  await retry(() => panel("document.querySelector('#messages').textContent.includes('One tab is shared.')"), 'sidebar model tool call');
  await panel("document.querySelector('#settings-tab').click()");

  // Open a second trusted panel port so the full Chrome controller can be exercised
  // through the same message boundary used by the sidebar.
  await panel(`(() => {
    globalThis.testPort = chrome.runtime.connect({name:'ainsep-panel'});
    globalThis.replies = new Map();
    testPort.onMessage.addListener((message) => { if (message.id) replies.set(message.id, message); });
  })()`);
  let id = 0;
  const request = async (type, fields = {}) => {
    const key = String(++id);
    await panel(`testPort.postMessage(${JSON.stringify({ id: key, type, ...fields })})`);
    return retry(() => panel(`replies.get(${JSON.stringify(key)})`), type);
  };
  const state = (await request('state')).result;
  const tabId = state.active.id;
  assert.equal((await request('call', { name: 'browser_snapshot', args: { tabId } })).error, 'This tab is not shared with your session.');
  assert.equal((await request('share', { tabId, origin: web, transfer: true })).error, undefined);
  const snapshot = (await request('call', { name: 'browser_snapshot', args: { tabId } })).result;
  const ref = snapshot.frames[0].elements.find((element) => element.label === 'Save note').ref;
  const click = request('call', { name: 'browser_click', args: { tabId, ref } });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Save note')"), 'action review');
  assert.equal(await page("document.querySelector('output').textContent"), 'Ready');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.equal((await click).result.dispatched, true);
  assert.equal(await page("document.querySelector('output').textContent"), 'Saved');

  await panel(`(() => {
    const files = new DataTransfer();
    files.items.add(new File(['example'], 'note.txt', { type: 'text/plain' }));
    const field = document.querySelector('#files');
    field.files = files.files;
    field.dispatchEvent(new Event('change'));
  })()`);
  await retry(() => panel("document.querySelector('#attachment-names').textContent === 'note.txt'"), 'file selected from the sidebar');
  const attachments = (await request('call', { name: 'browser_list_attachments', args: { tabId } })).result.files;
  const fileRef = snapshot.frames[0].elements.find((element) => element.role === 'file input').ref;
  const attach = request('call', { name: 'browser_upload', args: { tabId, ref: fileRef, fileIds: [attachments[0].id] } });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Attach note.txt')"), 'attachment review');
  assert.equal(await page('document.querySelector("input[type=file]").files.length'), 0);
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.equal((await attach).result.dispatched, true);
  assert.equal(await page('document.querySelector("input[type=file]").files[0].name'), 'note.txt');
  assert.equal(await page('document.querySelector("input[type=file]").files[0].text()'), 'example');
  const dropdown = snapshot.frames[0].elements.find((element) => element.role === 'combobox');
  assert.deepEqual(dropdown.options, ['Design', 'Engineering']);
  const selection = request('call', { name: 'browser_select', args: { tabId, ref: dropdown.ref, label: 'Engineering' } });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Engineering')"), 'dropdown review');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.equal((await selection).result.dispatched, true);
  assert.equal(await page('document.querySelector("select").value'), 'Engineering');

  const scrollRef = snapshot.frames[0].elements.find(({ label }) => label === 'Scroll marker').ref;
  const scroll = request('call', { name: 'browser_scroll', args: { tabId, ref: scrollRef, direction: 'down', pixels: 150 } });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Scroll near')"), 'scroll approval');
  assert.equal(await page("document.querySelector('#scroll-area').scrollTop"), 0);
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.equal((await scroll).result.deltaY, 150);
  assert.equal(await page("document.querySelector('#scroll-area').scrollTop"), 150);

  await page(`(() => {
    document.querySelector('output').textContent = 'Waiting for key';
    document.querySelector('button').addEventListener('keydown', event => {
      event.preventDefault();
      document.querySelector('output').textContent = 'Pressed ' + event.key;
    }, { once: true });
  })()`);
  const press = request('call', { name: 'browser_press', args: { tabId, ref, key: 'Enter' } });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Press Enter')"), 'keyboard approval');
  assert.equal(await page("document.querySelector('output').textContent"), 'Waiting for key');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.equal((await press).result.dispatched, true);
  assert.equal(await page("document.querySelector('output').textContent"), 'Pressed Enter');

  const run = (name, args = {}, target = tabId) => request('call', { name, args: { tabId: target, ...args } });
  async function approve(label, pending) {
    await retry(() => panel(`document.querySelector('#reviews').textContent.includes(${JSON.stringify(label)})`), label + ' approval');
    await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
    const reply = await pending;
    if (reply.error) throw new Error(reply.error);
    return reply.result;
  }
  const latest = (await run('browser_snapshot')).result.frames[0].elements;
  const lookup = (label) => latest.find((element) => element.label === label).ref;
  await verifyManualCaption({ run, panel, page, ref: lookup('Review order') });
  const preference = await run('browser_element', { ref: lookup('Use saved preference') });
  assert.equal(preference.result?.element.checked, false, preference.error);
  assert.equal((await approve('Check checkbox', run('browser_check', { ref: lookup('Use saved preference'), checked: true }))).checked, true);
  assert.equal(await page("document.querySelector('input[type=checkbox]').checked"), true);
  await approve('Hover over', run('browser_hover', { ref: lookup('Hover marker') }));
  assert.equal(await page("document.querySelector('#hover-marker').dataset.over"), 'yes');
  for (const [gesture, verb] of [['click', 'Click'], ['double', 'Double-click'], ['right', 'Right-click']]) {
    await approve(verb, run('browser_click', { ref: lookup('Hover marker'), gesture }));
    assert.equal(await page(`document.querySelector('#hover-marker').dataset[${JSON.stringify(gesture)}]`), 'yes');
  }
  await approve('Drag', run('browser_drag', { ref: lookup('Card'), targetRef: lookup('Drop marker') }));
  await retry(() => page("document.querySelector('#drop-marker').dataset.drop === 'card'"), 'trusted HTML5 drop');
  await approve('Click', run('browser_click', { ref: lookup('Shadow action'), gesture: 'click' }));
  assert.equal(await page("document.body.dataset.shadow"), 'trusted');
  await approve('Replace text', run('browser_type', { ref: lookup('Shadow entry'), text: 'Ainsep shadow fixture' }));
  assert.equal(await page("document.querySelector('#open-shadow').shadowRoot.querySelector('input').value"), 'Ainsep shadow fixture');

  const found = (await run('browser_find', { query: 'Save note' })).result;
  assert.ok(found.matches.some(({ text }) => text.includes('Save note')));
  await page("void setTimeout(() => { const banner = document.createElement('p'); banner.textContent = 'New fixture marker'; document.body.prepend(banner); }, 400)");
  assert.equal((await run('browser_wait', { query: 'New fixture marker', timeoutMs: 4000 })).result.conditionMet, true);

  await page("document.querySelector('output').textContent = 'Batch preserved'");
  const failed = (await request('call', { name: 'browser_batch', args: { steps: [
    { name: 'browser_click', arguments: { tabId, ref: crypto.randomUUID() + ':1' } },
    { name: 'browser_click', arguments: { tabId, ref: lookup('Save note') } },
  ] } })).result;
  assert.equal(failed.complete, false);
  assert.equal(failed.failedTool, 'browser_click');
  assert.equal(await page("document.querySelector('output').textContent"), 'Batch preserved');
  const readings = (await request('call', { name: 'browser_batch', args: { steps: [
    { name: 'browser_find', arguments: { tabId, query: 'Save note' } },
    { name: 'browser_wait', arguments: { tabId, query: 'New fixture marker', timeoutMs: 1000 } },
  ] } })).result;
  assert.equal(readings.complete, true);
  assert.equal(readings.entries.length, 2);

  assert.equal((await run('browser_dialog', { action: 'watch' })).result.watching, true);
  const watchedCapture = await approve('Share this masked screenshot', run('browser_screenshot'));
  assert.ok(watchedCapture.regionsMasked >= 4);
  assert.ok(watchedCapture.image.data.length > 100);
  await page(`document.querySelector('button').onclick = () => {
    document.querySelector('output').textContent = confirm('Keep this fixture note?') ? 'Dialog approved' : 'Dialog dismissed';
  }; true`);
  const dialogClick = await approve('Click button', run('browser_click', { ref: lookup('Save note') }));
  assert.equal(dialogClick.requiresDialog, true);
  await retry(async () => (await run('browser_dialog', { action: 'status' })).result?.dialog?.type === 'confirm', 'native confirm opened');
  assert.equal((await approve('Accept confirm', run('browser_dialog', { action: 'accept' }))).accepted, true);
  await retry(() => page("document.querySelector('output').textContent === 'Dialog approved'"), 'native confirm accepted');
  for (const [tool, args, review] of [
    ['browser_click', { gesture: 'click' }, 'Click “Save note”'],
    ['browser_press', { key: 'Enter', native: true }, 'using native keyboard input'],
  ]) {
    const receipt = await approve(review, run(tool, { ref: lookup('Save note'), ...args }));
    assert.equal(receipt.dispatched, 'queued');
    assert.equal(receipt.requiresDialog, true);
    assert.equal((await run('browser_dialog', { action: 'status' })).result.dialog?.type, 'confirm');
    assert.equal((await approve('Dismiss confirm', run('browser_dialog', { action: 'dismiss' }))).accepted, false);
    await retry(() => page("document.querySelector('output').textContent === 'Dialog dismissed'"), 'native input dialog dismissed');
    assert.equal((await run('browser_dialog', { action: 'status' })).result.watching, true);
    await page("document.querySelector('output').textContent = 'Ready'");
  }
  assert.equal((await run('browser_dialog', { action: 'stop' })).result.watching, false);
  await page("document.querySelector('button').onclick = () => { document.querySelector('output').textContent = 'Saved'; }; true");

  const unshared = (await request('state')).result.embeds.find((entry) => entry.origin === peer);
  assert.ok(unshared && !unshared.shared);
  assert.match((await run('browser_find', { frameId: unshared.frameId, query: 'Peer frame text' })).error, /access was released/);
  await panel("document.querySelector('#embedded-frames').open = true; document.querySelector('#embedded-frame-actions button').click()", true);
  await retry(async () => (await request('state')).result.embeds.some((entry) => entry.origin === peer && entry.shared), 'embedded frame grant');
  const embedded = (await run('browser_snapshot')).result.frames.find((frame) => frame.frameId === unshared.frameId);
  const peerRef = embedded.elements.find(({ label }) => label === 'Peer frame button').ref;
  const scopedText = (await run('browser_find', { frameId: embedded.frameId, query: 'Peer frame text' })).result;
  assert.ok(scopedText.matches.length);
  await approve('Click button', run('browser_click', { ref: peerRef }));
  await retry(() => page("document.body.dataset.peer === 'clicked'"), 'approved input in embedded frame');
  await approve('Click', run('browser_click', { ref: peerRef, gesture: 'click' }));
  await retry(() => page("document.body.dataset.peer === 'trusted'"), 'trusted input in embedded frame');
  await page("document.querySelector('#peer-frame').style.opacity = '0'; true");
  await assert.rejects(approve('Click button', run('browser_click', { ref: peerRef })), /hidden or transformed/);
  await page("document.querySelector('#peer-frame').style.opacity = ''; true");
  await page(`document.querySelector('#peer-frame').src = ${JSON.stringify(peer + '/replacement')}; true`);
  await retry(async () => (await request('state')).result.embeds.some((entry) => entry.origin === peer
    && entry.documentId !== unshared.documentId && !entry.shared), 'new frame has no inherited grant');
  assert.match((await run('browser_element', { ref: peerRef })).error, /Stale|reference|released/);

  const diagnostic = run('browser_diagnostics', { durationMs: 2200 });
  await page(`(() => {
    const emit = () => { console.warn('fixture_private_canary_297'); void fetch('/fixture-missing?token=fixture_private_canary_297').catch(() => {}); };
    const timer = setInterval(emit, 140);
    setTimeout(() => clearInterval(timer), 2800);
  })()`);
  const observed = await diagnostic;
  assert.ok(observed.result?.network.httpErrors > 0, observed.error);
  assert.ok(Object.values(observed.result.console.levels).some((count) => count > 0));
  assert.doesNotMatch(JSON.stringify(observed), /fixture_private_canary_297/);
  const detailed = run('browser_diagnostics', { detail: true, durationMs: 1200 });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('individual console')"), 'detailed diagnostics approval');
  await page(`(() => {
    const timer = setInterval(() => { console.info('fixture_detail_canary'); void fetch('/fixture-missing?secret=fixture_detail_canary'); }, 150);
    setTimeout(() => clearInterval(timer), 1500);
  })()`);
  const detailResult = await approve('individual console', detailed);
  assert.ok(detailResult.detail.console.some(({ level, elapsedMs }) => level === 'info' && elapsedMs >= 0));
  assert.ok(detailResult.detail.network.some(({ status }) => status === 404));
  assert.doesNotMatch(JSON.stringify(detailResult), /fixture_detail_canary|fixture-missing/);

  const downloadDir = directory + '/local downloads';
  await mkdir(downloadDir);
  await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true });
  async function verifyDownload(receipt) {
    const info = await retry(async () => {
      const items = await panel(`chrome.downloads.search({id:${receipt.downloadId}})`);
      return items.find(({ state }) => state === 'complete');
    }, 'Chrome download completed');
    assert.ok((await realpath(info.filename)).startsWith(await realpath(downloadDir) + '/'), 'Chrome writes the artifact inside the isolated fixture');
    return readFile(info.filename);
  }
  const file = await approve('Save the file', run('browser_download', { url: web + '/fixture-download' }));
  assert.equal((await verifyDownload(file)).toString(), 'Ainsep controlled fixture bytes');
  const pdf = await approve('Save a PDF', run('browser_pdf'));
  const printed = await verifyDownload(pdf);
  assert.equal(printed.subarray(0, 4).toString(), '%PDF');
  assert.ok(printed.length > 500);

  const siteReview = "document.querySelector('#reviews').textContent.includes('let this session open other pages')";
  const protectedOpen = run('browser_tab', { action: 'open', url: web.replace('127.0.0.1', 'localhost') });
  await retry(() => panel(siteReview), 'cross-site approval');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Decline').click()");
  assert.match((await protectedOpen).error, /Site approval declined/);
  const opened = await approve('in an AINSEP tab', run('browser_tab', { action: 'open', url: web + '/new-tab' }));
  assert.ok(opened.shared && opened.grouped);
  assert.equal((await approve('Focus', run('browser_tab', { action: 'focus' }, opened.tabId))).focused, true);
  assert.equal((await approve('Close', run('browser_tab', { action: 'close' }, opened.tabId))).disposed, true);
  // An agent opens a site by itself. The first open asks once for the site, and Allow site requests host access in the click.
  const agentOpen = request('call', { name: 'browser_open', args: { url: web + '/new-tab' } });
  await retry(() => panel(siteReview), 'site approval');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow site').click()", true);
  const agentTab = await agentOpen;
  assert.ok(agentTab.result?.shared && agentTab.result.grouped, agentTab.error);
  assert.ok((await run('browser_snapshot', {}, agentTab.result.tabId)).result.frames.length > 0);
  const reopened = await request('call', { name: 'browser_open', args: { url: web + '/new-tab' } });
  assert.ok(reopened.result?.shared, 'an approved site opens again without another review');
  for (const id of [agentTab.result.tabId, reopened.result.tabId]) {
    assert.equal((await approve('Close', run('browser_tab', { action: 'close' }, id))).disposed, true);
  }
  await panel(`chrome.tabs.update(${tabId},{active:true})`);

  assert.equal((await request('workflow-record', { tabId })).error, undefined);
  await clickFixtureButton(page, '#review-order');
  assert.equal(await page("document.querySelector('#review-order').dataset.clicked"), 'yes');
  await clickFixtureButton(page, 'button');
  await retry(async () => (await request('state')).result.workflows.recording?.count === 1, 'trusted click recording');
  assert.equal((await request('workflow-save', { name: 'Save a note' })).error, undefined);
  const recipe = (await request('state')).result.workflows.items.find(({ name }) => name === 'Save a note');
  assert.equal(recipe.steps.length, 1);
  assert.equal(recipe.steps[0].label, 'Save note');
  await page("document.querySelector('output').textContent = 'Ready'");
  const replay = request('workflow-run', { workflowId: recipe.id, tabId });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Save note')"), 'recorded workflow approval');
  assert.equal(await page("document.querySelector('output').textContent"), 'Ready');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.equal((await replay).result.steps, 1);
  assert.equal(await page("document.querySelector('output').textContent"), 'Saved');

  assert.equal((await run('browser_handoff', { action: 'request', reason: 'manual' })).result.status, 'waiting_for_user');
  assert.match((await run('browser_snapshot')).error, /resume it in the sidebar/);
  await retry(() => panel("Boolean(document.querySelector('#handoffs button'))"), 'manual handoff in the sidebar');
  await panel("document.querySelector('#handoffs button').click()", true);
  await retry(async () => (await run('browser_handoff', { action: 'status' })).result?.status === 'ready', 'manual handoff resume');

  assert.equal((await request('workflow-check-create', { tabId, name: 'Page canary', phrase: 'Test page' })).error, undefined);
  const check = (await request('state')).result.workflows.items.find(({ name }) => name === 'Page canary');
  assert.equal((await request('workflow-schedule', { workflowId: check.id, minutes: 60 })).error, undefined);
  assert.equal(await panel(`chrome.alarms.get(${JSON.stringify('ainsep.workflow.' + check.id)}).then(({ periodInMinutes }) => periodInMinutes)`), 60);
  await panel(`chrome.alarms.create(${JSON.stringify('ainsep.workflow.' + check.id)}, { when: Date.now() + 200 })`);
  await retry(async () => (await request('state')).result.workflows.items
    .find(({ id }) => id === check.id).outcome?.status === 'Phrase found.', 'scheduled page check fired');

  await page("document.querySelector('button').textContent = 'Different action'");
  // The replay has already replaced the prior snapshot. Inspect the changed live target through a fresh reference.
  const changedSnapshot = (await request('call', { name: 'browser_snapshot', args: { tabId } })).result;
  const changedRef = changedSnapshot.frames[0].elements.find(({ label }) => label === 'Different action').ref;
  await page("document.querySelector('button').textContent = 'Changed again'");
  assert.match((await request('call', { name: 'browser_click', args: { tabId, ref: changedRef } })).error, /target changed/);
  await page("location.href = '/other'; true").catch(() => {});
  await retry(() => page("location.pathname === '/other' && document.readyState === 'complete'"), 'navigation');
  assert.match((await request('call', { name: 'browser_click', args: { tabId, ref } })).error, /Stale/);
  for (const [direction, path] of [['back', '/'], ['forward', '/other'], ['reload', '/other']]) {
    const oldDocument = await page('performance.timeOrigin');
    const command = request('call', { name: 'browser_history', args: { tabId, direction } });
    await retry(() => panel(`document.querySelector('#reviews').textContent.includes(${JSON.stringify(direction === 'reload' ? 'Reload' : 'Go ' + direction)})`),
      `history ${direction} approval`);
    await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
    const completed = await command;
    assert.equal(completed.result?.dispatched, 'queued', completed.error);
    await retry(() => page(`location.pathname === ${JSON.stringify(path)} && document.readyState === 'complete'
      && performance.timeOrigin !== ${oldDocument}`), `history ${direction}`);
  }
  await panel("document.querySelector('#stop').click()");
  await retry(async () => (await request('call', { name: 'browser_list_tabs' })).result.paused, 'Stop');
  assert.deepEqual((await request('call', { name: 'browser_list_tabs' })).result.tabs, []);

  const companion = fileURLToPath(new URL('../../src/companion/ainsep.mjs', import.meta.url));
  const extensionId = new URL(worker.url).hostname;
  // Register the way `install --browser chrome-for-testing --user-data-dir <profile>` does.
  const plan = installPlan({ extensionId, entry: companion, home: directory, browser: 'chrome-for-testing',
    userDataDir: profile, configHome: process.env.XDG_CONFIG_HOME });
  assert.equal(plan.manifest, `${profile}/NativeMessagingHosts/${plan.config.name}.json`);
  const launcher = directory + '/run-native.sh';
  const hostPidFile = directory + '/native.pid';
  const hosts = dirname(plan.manifest);
  const socketDir = directory + '/ipc';
  await mkdir(hosts, { recursive: true });
  await writeFile(launcher, plan.script.replace('#!/bin/sh\n', () =>
    `#!/bin/sh\nexport AINSEP_SOCKET_DIR='${socketDir}'\necho "$$" > '${hostPidFile}'\n`), { mode: 0o700 });
  await writeFile(plan.manifest, JSON.stringify({ ...plan.config, path: launcher }));
  await panel("document.querySelector('#agent-settings').open = true; document.querySelector('#connect').click()");
  await retry(() => panel(`(() => {
    const state = document.querySelector('#connection-status').textContent;
    if (state !== 'Connected' && state !== 'Connecting…') throw new Error(state);
    return state === 'Connected';
  })()`), 'Chrome Native Messaging companion');

  mcp = spawn(process.execPath, [companion, 'mcp', '--browser', 'chrome-for-testing'], {
    env: { ...process.env, AINSEP_SOCKET_DIR: socketDir }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  mcp.stderr.on('data', (chunk) => { logs = (logs + chunk).slice(-5000); });
  const replies = new Map();
  readMessages(mcp.stdout, { onError: (error) => { logs += error.message; }, onMessage: (message) => replies.set(message.id, message) });
  const rpc = async (method, params) => {
    const key = ++id;
    mcp.stdin.write(encodeMessage({ jsonrpc: '2.0', id: key, method, params }));
    const reply = await retry(() => replies.get(key), method);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  };
  const tool = (name, args) => rpc('tools/call', { name, arguments: args });
  await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'DoItForMe', version: '1.0.0' } });
  assert.equal((await rpc('tools/list')).tools.length, platformTools('chrome').length);
  assert.deepEqual((await tool('browser_list_tabs')).structuredContent.tabs, []);
  await panel("document.querySelector('#chat-tab').click()");
  await page("globalThis.titleNoise = setInterval(() => { document.title = 'Ainsep fixture ' + performance.now(); }, 20); true");
  assert.equal((await tool('browser_request_tab')).structuredContent.status, 'waiting_for_user');
  await retry(() => panel(`!document.querySelector('#task-prompts').hidden && !document.querySelector('#share-request').hidden
    && !document.querySelector('#pane-chat').hidden && document.querySelector('#requests button')?.textContent.includes('MCP session')`),
  'first external tab request in Chat during page updates', 40);
  await page("clearInterval(globalThis.titleNoise); document.title = 'Ainsep fixture'; true");
  await panel("document.querySelector('#requests button').click()", true);
  await retry(() => panel("document.querySelector('#tab-badge').textContent.startsWith('MCP session')"), 'share with external client');
  const remoteSnapshot = (await tool('browser_snapshot', { tabId })).structuredContent;
  const remoteRef = remoteSnapshot.frames[0].elements.find((element) => element.label === 'Save note').ref;
  const remoteBatch = await tool('browser_batch', { steps: [
    { name: 'browser_element', arguments: { tabId, ref: remoteRef } },
    { name: 'browser_find', arguments: { tabId, query: 'Save note' } },
  ] });
  assert.equal(remoteBatch.structuredContent?.complete, true, JSON.stringify(remoteBatch));
  assert.equal(remoteBatch.structuredContent.entries[0].result.element.label, 'Save note');
  const remoteClick = tool('browser_click', { tabId, ref: remoteRef });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Save note')"), 'external action review');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  assert.equal((await remoteClick).structuredContent.dispatched, true);
  assert.equal(await page("document.querySelector('output').textContent"), 'Saved');
  const checkboxRef = remoteSnapshot.frames[0].elements.find((element) => element.label === 'Use saved preference').ref;
  await page("document.querySelector('output').textContent = 'Ready'; document.querySelector('input[type=checkbox]').checked = false");
  const partialBatch = tool('browser_batch', { steps: [
    { name: 'browser_click', arguments: { tabId, ref: remoteRef } },
    { name: 'browser_check', arguments: { tabId, ref: checkboxRef, checked: true } },
  ] });
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Save note')"), 'first MCP batch review');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  await retry(() => panel("document.querySelector('#reviews').textContent.includes('Use saved preference')"), 'second MCP batch review');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Decline').click()");
  const declinedBatch = await partialBatch;
  assert.equal(declinedBatch.isError, undefined);
  assert.equal(declinedBatch.structuredContent.complete, false);
  assert.equal(declinedBatch.structuredContent.failedTool, 'browser_check');
  assert.equal(declinedBatch.structuredContent.error, 'Action declined, cancelled, or timed out.');
  assert.deepEqual(declinedBatch.structuredContent.entries.map(({ name, result }) => [name, result.dispatched]), [['browser_click', true]]);
  assert.equal(await page("document.querySelector('output').textContent"), 'Saved');
  assert.equal(await page("document.querySelector('input[type=checkbox]').checked"), false);
  const screenshot = tool('browser_screenshot', { tabId, imageBytes: 128_000 });
  await retry(() => panel("document.querySelector('#reviews img')?.naturalWidth > 0"), 'masked screenshot preview');
  const field = await page(`(() => {
    const rect = document.querySelector('input[type=password]').getBoundingClientRect();
    return { x: (rect.left + rect.width / 2) / visualViewport.width, y: (rect.top + rect.height / 2) / visualViewport.height };
  })()`);
  const color = await panel(`(() => {
    const image = document.querySelector('#reviews img');
    const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return [...ctx.getImageData(${field.x} * canvas.width, ${field.y} * canvas.height, 1, 1).data];
  })()`);
  assert.ok(color.slice(0, 3).every((channel, index) => Math.abs(channel - [20, 32, 30][index]) < 18), 'password region is masked in the actual image');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  const captured = await screenshot;
  assert.ok(captured.structuredContent.regionsMasked >= 4);
  assert.ok(captured.content.some((block) => block.type === 'image' && block.mimeType === 'image/jpeg' && block.data.length > 100));
  assert.equal(Object.hasOwn(captured.structuredContent, 'image'), false);
  assert.ok(captured.content.find((block) => block.type === 'image').data.length <= 14_000);
  const cropBounds = await page(`(() => {
    const r = document.querySelector('input[type=password]').getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2) - 10, y: Math.round(r.top + r.height / 2) - 10, width:20, height:20 };
  })()`);
  const crop = tool('browser_screenshot', { tabId, region: cropBounds });
  await retry(() => panel("document.querySelector('#reviews img')?.naturalWidth > 0"), 'regional screenshot preview');
  const croppedCenter = await panel(`(() => {
    const image = document.querySelector('#reviews img');
    const canvas = new OffscreenCanvas(1, 1);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, Math.floor(image.naturalWidth / 2), Math.floor(image.naturalHeight / 2), 1, 1, 0, 0, 1, 1);
    return [...ctx.getImageData(0, 0, 1, 1).data];
  })()`);
  assert.ok(croppedCenter.slice(0, 3).every((channel, index) => Math.abs(channel - [20, 32, 30][index]) < 18),
    'the cropped preview still masks the password region');
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  const cropped = (await crop).structuredContent;
  assert.deepEqual(cropped.region, cropBounds);
  assert.ok(cropped.width < captured.structuredContent.width);
  // Font metrics decide whether a neighbouring field's padded mask also touches the crop.
  assert.ok(cropped.regionsMasked >= 1 && cropped.regionsMasked < captured.structuredContent.regionsMasked);
  assert.deepEqual(cropped.viewport, captured.structuredContent.viewport);

  const openCaptureFixture = async (path) => {
    await page.command('Page.navigate', { url: web + path });
    await retry(() => page(`location.pathname === ${JSON.stringify(path)} && document.readyState === 'complete'`), path);
  };
  await openCaptureFixture('/full-page-capture/stable');
  await page('scrollTo(0, 117)');
  await retry(() => page('scrollY === 117'), 'nonzero fixture scroll');
  const offscreen = await page(`(() => {
    const coordinates = (selector) => {
      const rect = document.querySelector(selector).getBoundingClientRect();
      return [(rect.left + rect.width / 2 + scrollX) / document.scrollingElement.scrollWidth,
        (rect.top + rect.height / 2 + scrollY) / document.scrollingElement.scrollHeight];
    };
    return { field: coordinates('#offscreen-secret'), control: coordinates('#control'),
      beyondViewport: document.querySelector('#offscreen-secret').getBoundingClientRect().top > innerHeight };
  })()`);
  assert.equal(offscreen.beyondViewport, true);
  const fullPage = tool('browser_screenshot', { tabId, fullPage: true });
  await Promise.race([
    retry(() => panel("document.querySelector('#reviews img')?.naturalWidth > 0"), 'masked full-page screenshot preview'),
    fullPage.then((result) => assert.fail(`Full-page capture finished before approval: ${JSON.stringify(result.structuredContent ?? result.content)}`)),
  ]);
  const fullPreview = await panel(`(() => {
    const image = document.querySelector('#reviews img');
    const canvas = new OffscreenCanvas(image.naturalWidth, image.naturalHeight);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    const colors = ${JSON.stringify([offscreen.field, offscreen.control])}
      .map(([x, y]) => [...context.getImageData(Math.floor(x * canvas.width), Math.floor(y * canvas.height), 1, 1).data].slice(0, 3));
    return { colors, data: image.src.split(',')[1] };
  })()`);
  for (const [index, expected] of [[20, 32, 30], [0, 0, 255]].entries()) {
    assert.ok(fullPreview.colors[index].every((channel, component) => Math.abs(channel - expected[component]) < 18),
      `full-page offscreen sample ${index}: ${fullPreview.colors[index]} expected ${expected}`);
  }
  assert.deepEqual(await page('[scrollX, scrollY]'), [0, 117]);
  await panel("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()");
  const fullImage = await fullPage;
  assert.equal(fullImage.structuredContent.fullPage, true);
  assert.equal(fullImage.structuredContent.documentSize.height, 2100);
  assert.equal(fullImage.structuredContent.regionsMasked, 1);
  assert.equal(Object.hasOwn(fullImage.structuredContent, 'screenshotId'), false);
  assert.equal(fullImage.content.find(({ type }) => type === 'image').data, fullPreview.data);
  assert.deepEqual(await page('[scrollX, scrollY]'), [0, 117]);

  for (const [variant, expected] of [['fixed', /without fixed, sticky/], ['sticky', /without fixed, sticky/],
    ['animated', /without running animations/], ['changing', /page shifted during full-page capture/]]) {
    await openCaptureFixture('/full-page-capture/' + variant);
    const rejected = await tool('browser_screenshot', { tabId, fullPage: true });
    assert.equal(rejected.isError, true, `${variant} fixture was eligible for capture`);
    assert.match(rejected.content[0].text, expected);
    assert.equal(await panel("document.querySelector('#reviews img') === null"), true);
  }
  console.log(`Chrome full-page capture passed off-screen pixel checks ${JSON.stringify(fullPreview.colors)}, unchanged scroll, and layout rejection before review.`);
  await openCaptureFixture('/other');

  await panel("document.querySelector('#visual-pointer').checked = true; document.querySelector('#visual-caption').value = 'Ainsep fixture caption'; document.querySelector('#visual-start').click()");
  await retry(() => panel("document.querySelector('#visual-status').textContent.startsWith('Recording ')"), 'visual recording started');
  assert.equal(await panel(`chrome.action.getBadgeText({ tabId: ${tabId} })`), 'REC');
  const pointer = await page(`(() => {
    const r = document.querySelector('#hover-marker').getBoundingClientRect();
    return {x:r.left + r.width / 2, y:r.top + r.height / 2};
  })()`);
  await page.command('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pointer });
  await page.command('Input.dispatchMouseEvent', { type: 'mousePressed', ...pointer, button: 'left', clickCount: 1 });
  await page.command('Input.dispatchMouseEvent', { type: 'mouseReleased', ...pointer, button: 'left', clickCount: 1 });
  await delay(1_400);
  await panel("document.querySelector('#visual-stop').click()");
  await retry(() => panel("!document.querySelector('#visual-download').hidden"), 'local clip export');
  const webmHeader = await panel(`fetch(document.querySelector('#visual-download').href)
    .then(response => response.arrayBuffer()).then(bytes => [...new Uint8Array(bytes.slice(0, 4))])`);
  assert.deepEqual(webmHeader, [26, 69, 223, 163]);
  const gifHeader = await panel(`fetch(document.querySelector('#visual-download-gif').href)
    .then(response => response.blob()).then(async (blob) => {
      const image = await createImageBitmap(blob);
      const header = await blob.slice(0, 6).text();
      image.close();
      return header;
    })`);
  assert.equal(gifHeader, 'GIF89a');
  const hasClickMarker = await panel(`fetch(document.querySelector('#visual-download-gif').href)
    .then(response => response.blob()).then(async (data) => {
      const decoder = new ImageDecoder({ data: data.stream(), type: 'image/gif' });
      try {
        await decoder.completed;
        for (let n = 0; n < decoder.tracks.selectedTrack.frameCount; n++) {
          const {image} = await decoder.decode({frameIndex:n});
          try {
            const canvas = new OffscreenCanvas(image.displayWidth, image.displayHeight);
            const context = canvas.getContext('2d', {willReadFrequently:true});
            context.drawImage(image,0,0);
            const pixels = context.getImageData(0,0,canvas.width,canvas.height).data;
            for (let i = 0; i < pixels.length; i += 4) {
              if (pixels[i] >= 218 && pixels[i+1] >= 146 && pixels[i+1] <= 219 && pixels[i+2] <= 85) return true;
            }
          } finally { image.close(); }
        }
        return false;
      } finally { decoder.close(); }
    })`);
  assert.ok(hasClickMarker, 'the exported GIF shows an opt-in trusted click marker');
  assert.equal(await panel(`chrome.action.getBadgeText({ tabId: ${tabId} })`), '');

  await panel("document.querySelector('#visual-pointer').checked = false; document.querySelector('#visual-caption').value = ''; document.querySelector('#visual-start').click()");
  await retry(() => panel("document.querySelector('#visual-status').textContent.startsWith('Recording ')"), 'visual recording restarted');
  await delay(850);
  await page("location.href = '/after-recording'; true").catch(() => {});
  await retry(() => panel("!document.querySelector('#visual-status').textContent.startsWith('Recording ')"), 'visual recording stops on navigation');
  assert.equal(await panel(`chrome.action.getBadgeText({ tabId: ${tabId} })`), '');

  await retry(() => page("location.pathname === '/after-recording' && document.readyState === 'complete'"), 'default recording destination');
  await panel("document.querySelector('#visual-follow').checked = true; document.querySelector('#visual-start').click()");
  await retry(() => panel("document.querySelector('#visual-status').textContent.startsWith('Recording ')"), 'navigation-following recording');
  await delay(1000);
  await page("void setTimeout(() => { location.href = '/continued-recording'; }, 0)");
  await retry(() => page("location.pathname === '/continued-recording' && document.readyState === 'complete'"), 'same-site recording destination');
  await retry(() => panel(`chrome.action.getBadgeText({tabId:${tabId}}).then(text => {
    if (text === 'REC') return true;
    throw new Error(document.querySelector('#visual-status').textContent);
  })`), 'recording badge restored after same-site navigation', 40);
  await delay(1300);
  await panel("document.querySelector('#visual-stop').click()");
  await retry(() => panel("!document.querySelector('#visual-status').textContent.startsWith('Finishing')"), 'clip spanning two pages');
  const capturedColors = await panel(`fetch(document.querySelector('#visual-download-gif').href)
    .then(response => response.blob()).then(async (data) => {
      const decoder = new ImageDecoder({ data: data.stream(), type: 'image/gif' });
      await decoder.completed;
      const canvas = new OffscreenCanvas(1, 1);
      const pixels = canvas.getContext('2d', {willReadFrequently:true});
      try {
        const count = decoder.tracks.selectedTrack.frameCount;
        const colors = [];
        for (const frameIndex of [0, count - 1]) {
          const {image} = await decoder.decode({frameIndex});
          try {
            pixels.drawImage(image, image.displayWidth - 8, image.displayHeight - 8, 1, 1, 0, 0, 1, 1);
            colors.push([...pixels.getImageData(0, 0, 1, 1).data].slice(0, 3));
          } finally { image.close(); }
        }
        return colors;
      } finally { decoder.close(); }
    })`);
  assert.deepEqual(capturedColors, [[0, 0, 255], [0, 255, 0]], 'GIF contains frames from both documents');

  const oldHost = Number(await readFile(hostPidFile, 'utf8'));
  assert.ok(Number.isSafeInteger(oldHost) && oldHost > 1);
  process.kill(oldHost, 'SIGTERM');
  await retry(async () => Number(await readFile(hostPidFile, 'utf8')) !== oldHost
    && await panel("document.querySelector('#connection-status').textContent === 'Connected'"), 'a new native companion after a disconnect');
  assert.deepEqual((await tool('browser_list_tabs')).structuredContent.tabs, [], 'reconnect does not inherit a grant');
  assert.equal((await tool('browser_request_tab')).structuredContent.status, 'waiting_for_user');
  await retry(() => panel("!document.querySelector('#share-request').hidden"), 'a new share request after reconnecting');
  await panel("document.querySelector('#requests button').click()", true);
  await retry(() => panel("document.querySelector('#tab-badge').textContent.startsWith('MCP session')"), 'tab shared after reconnect');

  const preRestartHost = Number(await readFile(hostPidFile, 'utf8'));
  if (coverageFile) await client.recordCoverage();
  client.close();
  client = undefined;
  await stopChrome(chrome);
  chrome = startChrome(web);
  const afterRestart = await retry(async () => {
    if (Number(await readFile(hostPidFile, 'utf8')) === preRestartHost) return;
    const reply = await tool('browser_list_tabs');
    if (reply.isError) throw new Error(reply.content[0].text);
    return reply.structuredContent;
  }, 'Chrome to restore the companion on browser startup', 240);
  assert.deepEqual(afterRestart.tabs, [], 'a full restart has no inherited tab grant');
  mcp.stdin.end();
  console.log('Chrome smoke passed: Chat and settings, native reconnect, browser restart, MCP approvals, trusted gestures, scoped reads, diagnostics, exports, masked capture, recording, workflows, and Stop.');
} catch (error) {
  console.error(error);
  console.error(logs);
  if (client?.errors.length) console.error(client.errors.join('\n'));
  throw error;
} finally {
  clearTimeout(deadline);
  mcp?.stdin.end();
  if (mcp && mcp.exitCode === null && mcp.signalCode === null) mcp.kill();
  if (coverageFile && client) await client.recordCoverage().catch((error) => console.error(error));
  client?.close();
  await stopChrome(chrome);
  fixture.closeAllConnections();
  fixture.close();
  embeddedFixture.closeAllConnections();
  embeddedFixture.close();
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
}
