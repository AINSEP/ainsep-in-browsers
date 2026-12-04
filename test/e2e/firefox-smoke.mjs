import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const archive = process.argv[2];
if (!archive) throw new Error('Pass a portable AINSEP in Browsers ZIP.');
const executable = process.env.AINSEP_FIREFOX ?? '/Applications/Firefox.app/Contents/MacOS/firefox';
const geckodriver = process.env.AINSEP_GECKODRIVER;
const profileAlias = 'smoke_' + randomBytes(5).toString('hex');
const extensionUuid = randomUUID();
const title = 'AINSEP Firefox fixture';

async function retry(test, description, timeout = 60_000) {
  const deadline = performance.now() + timeout;
  let failure;
  do {
    try {
      const result = await test();
      if (result) return result;
    } catch (error) { failure = error; }
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${description}.`, { cause: failure });
}

async function bidi(address) {
  const websocket = new WebSocket(address);
  await once(websocket, 'open');
  const pending = new Map();
  let sequence = 0;
  websocket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    clearTimeout(call.timeout);
    if (message.type === 'error') call.reject(new Error(`${message.error}: ${message.message}`));
    else call.resolve(message.result);
  });
  websocket.addEventListener('close', () => {
    for (const { timeout, reject } of pending.values()) {
      clearTimeout(timeout);
      reject(new Error('Firefox disconnected.'));
    }
    pending.clear();
  });
  function send(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Firefox did not answer ${method}.`));
      }, 60_000);
      pending.set(id, { resolve, reject, timeout });
      websocket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(context, expression, userActivation = false) {
    const result = await send('script.evaluate', { target: { context }, expression, awaitPromise: true, userActivation });
    if (result.type === 'exception') throw new Error(result.exceptionDetails.text);
    return result.result.value;
  }
  return { send, evaluate, close: () => websocket.close() };
}

const scratch = await realpath(await mkdtemp('/tmp/ainsep-firefox-'));
const profile = join(scratch, 'profile');
const packageDirectory = join(scratch, 'release');
const nativePidFile = join(scratch, 'native-host.pid');
const socketDir = join(scratch, 'ipc');
let plan;
let harnessOwnsRegistration = false;
let firefox;
let protocol;
let driverSession;
let mcp;
let logs = '';
const remember = (chunk) => { logs = (logs + chunk).slice(-6_000); };
const fixture = http.createServer((request, response) => {
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end(`<!doctype html><title>${title}</title><button id="change">Apply fixture change</button><output>Waiting</output>
    <script>document.querySelector('#change').onclick = () => { document.querySelector('output').textContent = 'AINSEP changed the page'; };</script>`);
});

try {
  await mkdir(profile);
  await mkdir(packageDirectory);
  const unzip = spawnSync('unzip', ['-q', resolve(archive), '-d', packageDirectory], { stdio: 'inherit' });
  if (unzip.error) throw unzip.error;
  assert.equal(unzip.status, 0);
  const extension = join(packageDirectory, 'apps/firefox-extension');
  const native = join(packageDirectory, 'src/companion');
  const entry = join(native, 'ainsep.mjs');
  const { installPlan, registerBrowser } = await import(pathToFileURL(join(native, 'install.mjs')));
  const { encodeMessage, readMessages } = await import(pathToFileURL(join(native, 'wire.mjs')));
  const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
  const extensionId = manifest.browser_specific_settings.gecko.id;
  assert.equal(manifest.name, 'AINSEP in Firefox');
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);

  const preferences = {
    'extensions.webextensions.uuids': JSON.stringify({ [extensionId]: extensionUuid }),
    'browser.shell.checkDefaultBrowser': false,
    'browser.aboutwelcome.enabled': false,
    'browser.startup.page': 0,
    'browser.startup.homepage_override.mstone': 'ignore',
    'dom.ipc.processPrelaunch.enabled': false,
  };
  await writeFile(join(profile, 'user.js'), Object.entries(preferences)
    .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join('\n'));
  // Firefox resolves native hosts outside the profile. Register a unique test-only alias.
  plan = installPlan({ extensionId, entry, profile: profileAlias, browser: 'firefox', configHome: process.env.XDG_CONFIG_HOME });
  for (const file of [plan.manifest, plan.launcher]) {
    await assert.rejects(access(file), { code: 'ENOENT' });
  }
  plan.script = plan.script.replace('#!/bin/sh\n', () =>
    `#!/bin/sh\nexport AINSEP_SOCKET_DIR='${socketDir}'\nprintf '%s\\n' "$$" > '${nativePidFile}'\n`);
  harnessOwnsRegistration = true;
  await registerBrowser(plan);

  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const site = `http://127.0.0.1:${fixture.address().port}/`;
  const otherSite = site.replace('127.0.0.1', 'localhost');
  const args = ['--no-remote', '--profile', profile];
  if (process.env.AINSEP_FIREFOX_VISIBLE !== '1') args.unshift('--headless');
  firefox = geckodriver
    ? spawn(geckodriver, ['--host', '127.0.0.1', '--port', '0', '--websocket-port', '0', '--allow-system-access'], { stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn(executable, [...args, '--remote-debugging-port', '0', '--remote-allow-system-access', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  firefox.stdout.on('data', remember);
  firefox.stderr.on('data', remember);
  await once(firefox, 'spawn');
  let capabilities;
  if (geckodriver) {
    const address = await retry(() => logs.match(/Listening on (127\.0\.0\.1:\d+)/)?.[1], 'geckodriver to listen', 75_000);
    const response = await fetch(`http://${address}/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilities: { alwaysMatch: {
        browserName: 'firefox', webSocketUrl: true, 'moz:firefoxOptions': { binary: executable, args },
      } } }),
      signal: AbortSignal.timeout(210_000),
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(value.message);
    driverSession = `http://${address}/session/${value.sessionId}`;
    capabilities = value.capabilities;
    protocol = await bidi(capabilities.webSocketUrl);
  } else {
    const endpoint = await retry(() => logs.match(/WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)/)?.[1],
      'Firefox to open its test debugging connection', 75_000);
    protocol = await bidi(endpoint + '/session');
    ({ capabilities } = await protocol.send('session.new', { capabilities: { alwaysMatch: {} } }));
  }
  const installed = await protocol.send('webExtension.install', { extensionData: { type: 'path', path: extension } });
  assert.equal(installed.extension, extensionId);
  console.log(`Firefox ${capabilities.browserVersion} loaded AINSEP in Firefox ${manifest.version}.`);

  const { context: page } = await protocol.send('browsingContext.create', { type: 'tab' });
  await protocol.send('browsingContext.navigate', { context: page, url: site, wait: 'complete' });
  assert.equal(await protocol.evaluate(page, 'document.title'), title);
  const { context: panel } = await protocol.send('browsingContext.create', { type: 'tab' });
  const panelUrl = `moz-extension://${extensionUuid}/${manifest.sidebar_action.default_panel}`;
  await protocol.send('browsingContext.navigate', { context: panel, url: panelUrl, wait: 'complete' });
  const ui = (expression, activation) => protocol.evaluate(panel, expression, activation);
  await retry(() => ui(`typeof browser === 'object' && document.querySelector('#tab-title')?.textContent !== 'Checking the active tab…'
    && document.querySelector('#connect')?.disabled === false`),
    'the Firefox sidebar and background page');
  async function assertPane(name) {
    const state = JSON.parse(await ui(`JSON.stringify({
      visible: [...document.querySelectorAll('[role=tabpanel]')]
        .filter(pane => !pane.hidden && getComputedStyle(pane).display !== 'none').map(pane => pane.id),
      selected: [...document.querySelectorAll('[role=tab][aria-selected=true]')].map(tab => tab.id),
    })`));
    assert.deepEqual(state.visible, [`pane-${name}`]);
    assert.deepEqual(state.selected, [`${name}-tab`]);
  }
  async function openPane(name) {
    await ui(`document.getElementById(${JSON.stringify(`${name}-tab`)}).click(); true`, true);
    await assertPane(name);
  }
  await assertPane('chat');
  assert.equal(await ui(`['#prompt-form', '#prompt', '#messages', '#send'].every(selector =>
    document.querySelector('#pane-chat').querySelector(selector))`), true);
  await ui("document.getElementById('chat-tab').focus(); true");
  const arrowRight = () => protocol.send('input.performActions', { context: panel, actions: [{ type: 'key', id: 'tab-navigation', actions: [
    { type: 'keyDown', value: '\uE014' }, { type: 'keyUp', value: '\uE014' },
  ] }] });
  await arrowRight();
  await assertPane('activity');
  assert.equal(await ui('document.activeElement.id'), 'activity-tab');
  await arrowRight();
  await assertPane('credentials');
  assert.equal(await ui('document.activeElement.id'), 'credentials-tab');
  assert.equal(await ui(`document.querySelector('#pane-credentials #key')?.type === 'password'
    && ['#provider', '#model', '#endpoint', '#model-form'].every(selector =>
      document.querySelector('#pane-credentials').querySelector(selector))`), true);
  await openPane('settings');
  assert.equal(await ui(`['#agent-settings', '#companion-profile', '#share', '#inspect'].every(selector =>
    document.querySelector('#pane-settings').querySelector(selector))
    && ['#connect', '#connection-status', '#stop'].every(selector => document.querySelector('.app-header').querySelector(selector))
    && !document.querySelector('#requests').closest('[role=tabpanel]')
    && !document.querySelector('#reviews').closest('[role=tabpanel]')`), true);
  await ui("document.querySelector('#agent-settings').open = true; true");
  console.log('Firefox sidebar opens to Chat, keeps the companion in the header, and exposes Activity, API key and Settings in separate tabs.');
  const scope = JSON.parse(await ui(`(async () => {
    const tab = (await browser.tabs.query({})).find(candidate => candidate.url === ${JSON.stringify(site)});
    const frames = await browser.webNavigation.getAllFrames({ tabId: tab.id });
    const root = frames.find(frame => frame.frameId === 0);
    const [sample] = await browser.scripting.executeScript({
      target: { tabId: tab.id, documentIds: [root.documentId] },
      func: () => document.title,
    });
    return JSON.stringify({ documentId: root.documentId, returnedDocument: sample.documentId, title: sample.result });
  })()`));
  assert.ok(scope.documentId);
  assert.equal(scope.returnedDocument, scope.documentId);
  assert.equal(scope.title, title);
  console.log('Firefox loaded the fixture and executed a read against its exact document ID.');
  await ui(`document.querySelector('#companion-profile').value = ${JSON.stringify(profileAlias)};
    document.querySelector('#companion-profile-form').requestSubmit(); true`, true);
  await retry(() => ui(`browser.storage.local.get('ainsep-companion-profile').then(s => s['ainsep-companion-profile'] === ${JSON.stringify(profileAlias)})`),
    'the named Firefox companion route');
  await ui("document.querySelector('#connect').click(); true", true);
  await retry(() => ui(`(() => {
    const status = document.querySelector('#connection-status').textContent;
    if (status !== 'Connected') throw new Error(status);
    return true;
  })()`), 'the real Firefox Native Messaging connection', 120_000);
  const firstNativePid = Number(await readFile(nativePidFile, 'utf8'));
  assert.ok(Number.isSafeInteger(firstNativePid) && firstNativePid > 1);
  console.log('Firefox connected to the native companion.');
  await openPane('chat');

  mcp = spawn(process.execPath, [entry, 'mcp', '--browser', 'firefox', '--profile', profileAlias], {
    env: { ...process.env, AINSEP_SOCKET_DIR: socketDir }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  mcp.stderr.on('data', remember);
  await once(mcp, 'spawn');
  const replies = new Map();
  readMessages(mcp.stdout, { onError: remember, onMessage: (message) => replies.set(message.id, message) });
  let sequence = 0;
  async function rpc(method, params) {
    const id = ++sequence;
    mcp.stdin.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
    const response = await retry(() => replies.get(id), method);
    replies.delete(id);
    if (response.error) throw new Error(response.error.message);
    return response.result;
  }
  async function call(name, args) {
    const result = await rpc('tools/call', { name, arguments: args });
    if (result.isError) throw new Error(result.content[0].text);
    return result.structuredContent;
  }
  const { serverInfo } = await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'AINSEP Firefox verification', version: '1' } });
  assert.equal(serverInfo.version, manifest.version);
  const { tools } = await rpc('tools/list');
  assert.ok(tools.some(({ name }) => name === 'browser_click'));
  assert.ok(tools.some(({ name }) => name === 'browser_open'));
  assert.ok(tools.some(({ name }) => name === 'browser_screenshot'));
  assert.ok(tools.every(({ name }) => name !== 'browser_dialog'));
  assert.deepEqual((await call('browser_list_tabs', {})).tabs, []);
  const opened = await call('browser_open', { url: otherSite });
  assert.ok(opened.opened && opened.shared);
  const openedId = opened.tabId;
  const openedRef = await retry(async () => {
    const snapshot = await call('browser_snapshot', { tabId: openedId });
    return snapshot.frames[0].elements.find(({ label }) => label === 'Apply fixture change')?.ref;
  }, 'snapshot the agent-opened Firefox tab');
  assert.equal((await call('browser_click', { tabId: openedId, ref: openedRef })).dispatched, true);
  assert.equal((await call('browser_verify', {
    tabId: openedId, condition: 'text_present', query: 'AINSEP changed the page',
  })).conditionMet, true);
  const moved = site + 'other';
  assert.equal((await call('browser_navigate', { tabId: openedId, url: moved })).dispatched, true);
  const sharedAt = async (url) => (await call('browser_list_tabs', {})).tabs.some(({ tabId, url: current }) =>
    tabId === openedId && current === url);
  await retry(() => sharedAt(moved), 'Firefox navigation across origins');
  for (const [direction, url] of [['back', otherSite], ['forward', moved], ['reload', moved]]) {
    assert.equal((await call('browser_history', { tabId: openedId, direction })).dispatched, true);
    await retry(() => sharedAt(url), `Firefox history ${direction}`);
  }
  assert.equal((await call('browser_tab', { tabId: openedId, action: 'close' })).disposed, true);
  await retry(() => ui(`(async () => {
    const target = (await browser.tabs.query({})).find(tab => tab.url === ${JSON.stringify(site)});
    if (!target) return false;
    await browser.tabs.update(target.id, { active: true });
    return true;
  })()`), 'activate the Firefox fixture tab');
  async function shareFixture() {
    assert.equal((await call('browser_request_tab', {})).status, 'waiting_for_user');
    await retry(() => ui(`(() => {
      const button = document.querySelector('#requests button');
      return document.querySelector('#tab-title').textContent === ${JSON.stringify(title)}
        && button && !button.disabled && button.getClientRects().length > 0;
    })()`), 'the visible Firefox tab grant request');
    await ui("document.querySelector('#requests button').click(); true", true);
    return retry(async () => {
      const notice = await ui("document.querySelector('#notice').textContent");
      if (notice) throw new Error(notice);
      return (await call('browser_list_tabs', {})).tabs[0];
    }, 'the Firefox grant');
  }
  const shared = await shareFixture();
  const { tabId } = shared;
  assert.equal(shared.url, site);
  const snapshot = await call('browser_snapshot', { tabId });
  const target = snapshot.frames[0].elements.find(({ label }) => label === 'Apply fixture change');
  assert.ok(target?.ref);
  assert.equal(await protocol.evaluate(page, "document.querySelector('output').textContent"), 'Waiting');
  assert.equal((await call('browser_click', { tabId, ref: target.ref })).dispatched, true);
  assert.equal(await protocol.evaluate(page, "document.querySelector('output').textContent"), 'AINSEP changed the page');
  const verified = await call('browser_verify', { tabId, condition: 'text_present', query: 'AINSEP changed the page' });
  assert.equal(verified.conditionMet, true);
  const extracted = await call('browser_extract', { tabId, fields: [{ name: 'title', kind: 'title' }] });
  assert.equal(extracted.fields.title, title);
  async function allowReview(text) {
    await retry(() => ui(`(() => {
      const review = document.querySelector('#reviews');
      return review.textContent.includes(${JSON.stringify(text)}) && review.getClientRects().length > 0;
    })()`), `Firefox approval to ${text}`);
    await ui("[...document.querySelectorAll('#reviews button')].find(button => button.textContent === 'Allow once').click(); true", true);
  }
  const evaluated = call('browser_evaluate', { tabId, expression: 'await Promise.resolve(document.title)' });
  void evaluated.catch(() => {});
  await allowReview('Run JavaScript');
  assert.equal((await evaluated).value, JSON.stringify(title));
  const firstConsoleRead = call('browser_console', { tabId });
  void firstConsoleRead.catch(() => {});
  await allowReview('read console messages and network requests');
  assert.equal((await firstConsoleRead).tracking, true);
  await protocol.evaluate(page, "console.warn('AINSEP fixture warning'); fetch('/ainsep-probe').then(() => true)");
  const warning = await retry(async () => (await call('browser_console', { tabId })).entries
    .find(({ text }) => text === 'AINSEP fixture warning'), 'the Firefox console hook');
  assert.equal(warning.level, 'warning');
  const probe = await retry(async () => (await call('browser_network', { tabId })).entries
    .find(({ url }) => url === `${site}ainsep-probe`), 'the Firefox request log');
  assert.deepEqual([probe.method, probe.status, probe.type], ['GET', 200, 'XHR']);
  console.log('Firefox ran approved JavaScript and read console messages and requests without a debugger.');
  assert.equal((await call('browser_handoff', { tabId, action: 'request', reason: 'manual' })).status, 'waiting_for_user');
  await retry(() => ui("Boolean(document.querySelector('#handoffs button'))"), 'the Firefox handoff control');
  await assert.rejects(call('browser_snapshot', { tabId }), /handoff|waiting|manual/i);
  await ui("document.querySelector('#handoffs button').click(); true", true);
  await retry(async () => (await call('browser_handoff', { tabId, action: 'status' })).status === 'ready', 'resume the Firefox session');
  await protocol.send('browsingContext.reload', { context: page, wait: 'complete' });
  await assert.rejects(call('browser_click', { tabId, ref: target.ref }), /reference|changed/);
  assert.equal(await protocol.evaluate(page, "document.querySelector('output').textContent"), 'Waiting');
  const hostProcess = spawnSync('ps', ['-ww', '-p', String(firstNativePid), '-o', 'command='], { encoding: 'utf8' });
  assert.equal(hostProcess.status, 0);
  assert.ok(hostProcess.stdout.includes(entry) && hostProcess.stdout.includes(profileAlias));
  process.kill(firstNativePid, 'SIGTERM');
  const reconnected = await retry(async () => {
    const nextNativePid = Number(await readFile(nativePidFile, 'utf8'));
    if (!Number.isSafeInteger(nextNativePid) || nextNativePid <= 1 || nextNativePid === firstNativePid) return;
    if (!await ui("document.querySelector('#connection-status').textContent === 'Connected'")) return;
    return call('browser_list_tabs', {});
  }, 'the Firefox native host to reconnect');
  assert.deepEqual(reconnected.tabs, []);
  assert.equal(await protocol.evaluate(page, "document.querySelector('output').textContent"), 'Waiting');
  await openPane('credentials');
  assert.equal((await shareFixture()).tabId, tabId);
  await assertPane('credentials');
  console.log('Firefox reconnected after its native host exited and accepted a fresh share.');
  const repeatSnapshot = await call('browser_snapshot', { tabId });
  const repeatRef = repeatSnapshot.frames[0].elements.find(({ label }) => label === 'Apply fixture change').ref;
  assert.equal((await call('browser_click', { tabId, ref: repeatRef })).dispatched, true);
  assert.equal(await protocol.evaluate(page, "document.querySelector('output').textContent"), 'AINSEP changed the page');
  assert.equal(await ui("document.querySelector('#reviews').hidden"), true);
  await ui("document.querySelector('#stop').click(); true", true);
  await retry(async () => !(await call('browser_list_tabs', {})).tabs.length, 'Firefox Stop releases the tab');
  await openPane('settings');
  await ui("document.querySelector('#connect').click(); true", true);
  await retry(() => ui(`browser.storage.local.get('ainsep-companion-enabled').then(settings =>
    settings['ainsep-companion-enabled'] === false && document.querySelector('#connection-status').textContent === 'Disconnected')`),
    'Firefox to turn off companion reconnect');
  console.log(`Firefox smoke passed. ${tools.length} MCP tools, sidebar navigation, native reconnect, agent-opened tabs, cross-site history, writes, stale reference rejection, and Stop.`);
} catch (error) {
  if (logs) console.error(logs);
  throw error;
} finally {
  mcp?.stdin.end();
  if (mcp?.exitCode === null && mcp.signalCode === null) mcp.kill();
  if (protocol) {
    protocol.close();
  }
  if (driverSession) await fetch(driverSession, { method: 'DELETE', signal: AbortSignal.timeout(4_000) }).catch(() => {});
  if (firefox?.exitCode === null && firefox.signalCode === null) {
    const exited = once(firefox, 'exit');
    firefox.kill();
    const forceExit = setTimeout(() => { firefox.kill('SIGKILL'); }, 3000).unref();
    try { await exited; } finally { clearTimeout(forceExit); }
  }
  fixture.closeAllConnections();
  fixture.close();
  if (harnessOwnsRegistration) {
    await Promise.all([rm(plan.manifest, { force: true }), rm(plan.launcher, { force: true })]);
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
