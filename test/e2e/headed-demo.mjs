import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { selectTestChromium } from '../../scripts/test-browser.mjs';

const runFile = promisify(execFile);
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    evidence: { type: 'string' }, 'intercept-fixture': { type: 'boolean' },
    'panel-tab': { type: 'boolean' },
    'launch-services': { type: 'boolean' }, 'hold-ms': { type: 'string', default: '0' },
  },
});
const [archive] = positionals;
const holdMs = Number(values['hold-ms']);
if (!archive || positionals.length !== 1 || !Number.isInteger(holdMs) || holdMs < 0 || holdMs > 300_000) {
  throw new Error('Usage: node test/e2e/headed-demo.mjs <portable.zip> [--evidence <new-directory>] [--hold-ms <0–300000>] [--intercept-fixture] [--launch-services] [--panel-tab]');
}
const chromeBinary = await selectTestChromium();
const title = 'Ainsep Live Demo';
const untouched = 'Waiting for an approved Ainsep click.';
const changed = 'Approved click received.';
const fixtureHtml = `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
    <style>
      :root{color-scheme:light;font-family:system-ui,sans-serif;color:#182927;background:#f7f7f0}
      main{margin:12vh auto 0;padding:36px;max-width:620px;background:#fffefa;border:1px solid #d5ded4;border-radius:18px}
      h1{font-size:38px;line-height:1.12;margin:0 0 16px}
      p{font-size:16px;line-height:1.5}
      button{color:white;background:#185c54;border:0;border-radius:8px;padding:12px 16px;font:600 17px system-ui;cursor:pointer}
      output{display:block;margin-top:24px;background:#e8f1e9;border-radius:8px;padding:14px;font-weight:600}
    </style>
    <main><h1>${title}</h1><p>Ainsep requests approval in the sidebar before clicking this demo button.</p>
    <button id="apply">Apply demo change</button><output>${untouched}</output></main>
    <script>
      document.querySelector('#apply').addEventListener('click', (event) => {
        const result = document.querySelector('output');
        result.dataset.trusted = String(event.isTrusted);
        result.textContent = '${changed}' + (event.isTrusted ? ' Chrome delivered a trusted click.' : '');
      });
    </script>`;
let fixtureServed = false;
const fixture = http.createServer((request, response) => {
  if (request.url !== '/') {
    response.writeHead(404).end();
    return;
  }
  if (!fixtureServed) {
    fixtureServed = true;
    console.log('Chrome requested the local fixture.');
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(fixtureHtml);
});

async function retry(check, description, attempts = 160) {
  let lastError;
  const deadline = performance.now() + 125 * attempts;
  do {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) { lastError = error; }
    await delay(125);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${description}.`, { cause: lastError });
}

function bindDevToolsSocket(socket, observers) {
  let id = 0;
  const pending = new Map();
  socket.addEventListener('close', () => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('Chrome closed the demo debugging connection.'));
    }
    pending.clear();
  });
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.method) observers.get(`${message.sessionId}:${message.method}`)?.(message.params);
    const task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    clearTimeout(task.timer);
    if (message.error) task.reject(new Error(`${task.method}: ${message.error.message}`));
    else task.resolve(message.result);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error('The demo debugging connection is closed.'));
      return;
    }
    const key = ++id;
    const timeoutMs = 25_000;
    const timer = setTimeout(() => {
      pending.delete(key);
      reject(new Error(`Chrome did not answer ${method} in ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);
    pending.set(key, { method, resolve, reject, timer });
    socket.send(JSON.stringify({ id: key, method, params, sessionId }));
  });
  return send;
}

async function loopbackDevTools(profile) {
  const [port, path] = (await retry(() => readFile(join(profile, 'DevToolsActivePort'), 'utf8'), 'Chrome startup', 480)).trim().split('\n');
  assert.match(String(port), /^\d+$/);
  assert.match(String(path), /^\/devtools\/browser\/[a-f0-9-]+$/);
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  try {
    await once(socket, 'open', { signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    socket.close();
    throw new Error('Chrome did not open the isolated test debugging connection.', { cause: error });
  }
  const observers = new Map();
  const send = bindDevToolsSocket(socket, observers);
  async function attach(targetId) {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const command = (method, params) => send(method, params, sessionId);
    const evaluate = async (expression, userGesture = false) => {
      const result = await command('Runtime.evaluate', { expression, awaitPromise: true, userGesture, returnByValue: true });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      }
      return result.result.value;
    };
    const observe = (method, handler) => {
      const key = `${sessionId}:${method}`;
      observers.set(key, handler);
      return () => observers.delete(key);
    };
    return { evaluate, command, observe };
  }
  return { send, attach, close: () => socket.close(), closed: once(socket, 'close') };
}

async function navigateUsingFixture(page, url) {
  const body = Buffer.from(fixtureHtml).toString('base64');
  const stop = page.observe('Fetch.requestPaused', ({ requestId, request, resourceType }) => {
    if (request.url === url && request.method === 'GET' && resourceType === 'Document') {
      console.log('Chrome paused the exact loopback fixture request.');
      void page.command('Fetch.fulfillRequest', {
        requestId, responseCode: 200, body, responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
      }).catch(() => {});
    } else {
      void page.command('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
  });
  try {
    await page.command('Fetch.enable', { patterns: [{ urlPattern: url, resourceType: 'Document', requestStage: 'Request' }] });
    const navigation = await page.command('Page.navigate', { url });
    if (navigation.errorText) throw new Error(navigation.errorText);
  } finally {
    stop();
    await page.command('Fetch.disable').catch(() => {});
  }
}

async function captureWindow(pid, path) {
  if (process.platform !== 'darwin') return false;
  const script = `import CoreGraphics
    let visible = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
    if CGPreflightScreenCaptureAccess(), let window = visible?.first(where: {
      $0[kCGWindowOwnerPID as String] as? Int == ${pid} && $0[kCGWindowLayer as String] as? Int == 0
    }), let id = window[kCGWindowNumber as String] as? Int { print(id) }`;
  try {
    const { stdout } = await runFile('/usr/bin/swift', ['-e', script], { timeout: 8000 });
    const windowId = stdout.trim();
    if (!/^\d+$/.test(windowId)) return false;
    await runFile('/usr/sbin/screencapture', ['-x', '-l', windowId, path], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

async function stopLaunchedBrowser(profile) {
  const { stdout } = await runFile('/bin/ps', ['-axo', 'pid=,command=']).catch(() => ({ stdout: '' }));
  const owned = stdout.split('\n').find((line) => line.includes(`--user-data-dir=${profile} `) && line.includes(chromeBinary + ' '));
  const pid = Number(owned?.trim().split(/\s+/, 1)[0]);
  if (pid) {
    // This runs from the demo's finally block, so report a failure instead of throwing past the rest of cleanup.
    try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') console.error(`Could not stop the demo browser: ${error.message}`); }
  }
}

const scratch = await realpath(await mkdtemp('/tmp/ainsep-visible-'));
const profile = join(scratch, 'chrome-profile');
const extracted = join(scratch, 'package');
const socketDir = join(scratch, 'ipc');
const evidence = values.evidence ? resolve(values.evidence) : undefined;
let browser;
let browserPid;
let mcp;
let protocol;
let logs = '';
const remember = (chunk) => { logs = (logs + chunk).slice(-4000); };
try {
  if (evidence) await mkdir(evidence);
  await mkdir(extracted);
  await runFile('/usr/bin/unzip', ['-q', resolve(archive), '-d', extracted], { timeout: 10_000 });
  const extension = join(extracted, 'apps', 'chrome-extension');
  const nativeHost = join(extracted, 'src', 'companion');
  const companion = join(nativeHost, 'ainsep.mjs');
  const { installPlan } = await import(pathToFileURL(join(nativeHost, 'install.mjs')));
  const { encodeMessage, readMessages } = await import(pathToFileURL(join(nativeHost, 'wire.mjs')));
  const manifestPath = join(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.ok(['AINSEP in Chrome', 'AINSEP in Firefox'].includes(manifest.name));
  // A local-only pregrant keeps Chrome’s separate site-permission prompt out of this repeatable demo.
  await writeFile(manifestPath, JSON.stringify({ ...manifest, host_permissions: ['http://127.0.0.1/*'] }));

  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const origin = `http://127.0.0.1:${fixture.address().port}`;
  const browserArgs = [
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--no-proxy-server', '--use-mock-keychain', '--password-store=basic', '--disable-gpu',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--window-size=1180,760', '--window-position=50,60', values['intercept-fixture'] ? 'about:blank' : `${origin}/`,
  ];
  if (values['launch-services']) {
    const app = chromeBinary.split('/Contents/MacOS/')[0];
    if (!app.endsWith('.app')) throw new Error('LaunchServices requires a macOS Chrome application bundle.');
    await runFile('/usr/bin/open', ['-n', '-F', '-a', app, '--args', ...browserArgs], { timeout: 15_000 });
  } else {
    browser = spawn(chromeBinary, browserArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    browser.stderr.on('data', remember);
    await once(browser, 'spawn');
    browserPid = browser.pid;
  }
  protocol = await loopbackDevTools(profile);
  if (!browserPid) {
    const { processInfo } = await protocol.send('SystemInfo.getProcessInfo');
    browserPid = processInfo.find(({ type }) => type === 'browser')?.id;
  }
  const { product } = await protocol.send('Browser.getVersion');
  const { id: extensionId } = await protocol.send('Extensions.loadUnpacked', { path: extension });
  console.log(`Visible ${product} loaded Ainsep ${manifest.version} in a temporary profile.`);

  const plan = installPlan({ extensionId, entry: companion, home: scratch, configHome: process.env.XDG_CONFIG_HOME });
  const launcher = join(scratch, 'run-native.sh');
  const hosts = join(profile, 'NativeMessagingHosts');
  await mkdir(hosts, { recursive: true });
  await writeFile(launcher, plan.script.replace('#!/bin/sh\n', `#!/bin/sh\nexport AINSEP_SOCKET_DIR='${socketDir}'\n`), { mode: 0o700 });
  await writeFile(join(hosts, plan.config.name + '.json'), JSON.stringify({ ...plan.config, path: launcher }), { mode: 0o600 });

  const targets = async () => (await protocol.send('Target.getTargets', { filter: [{}] })).targetInfos;
  const initial = values['intercept-fixture'] ? 'about:blank' : origin + '/';
  const { targetId: pageId } = await retry(async () =>
    (await targets()).find((target) => target.type === 'page' && target.url === initial), 'the demo page target');
  const page = await protocol.attach(pageId);
  const tabTarget = (await targets()).find((target) => target.type === 'tab' && target.url === initial)?.targetId ?? pageId;
  await protocol.send('Target.activateTarget', { targetId: tabTarget });
  const panelUrl = `chrome-extension://${extensionId}/${manifest.side_panel.default_path}`;
  if (values['panel-tab']) {
    await protocol.send('Target.createTarget', { url: panelUrl, background: false });
  } else {
    const workerTarget = await retry(async () => (await targets()).find((item) =>
      item.type === 'service_worker' && item.url === `chrome-extension://${extensionId}/${manifest.background.service_worker}`), 'Ainsep’s service worker');
    const worker = await protocol.attach(workerTarget.targetId);
    await retry(() => worker.evaluate('chrome.sidePanel.getPanelBehavior().then(behavior => behavior.openPanelOnActionClick)'),
      'Ainsep’s sidebar action registration');
    await protocol.send('Extensions.triggerAction', { id: extensionId, targetId: tabTarget });
  }
  const panelTarget = await retry(async () => (await targets()).find((item) => item.url === panelUrl), 'Ainsep’s Chrome panel');
  const panel = await protocol.attach(panelTarget.targetId);
  panel.observe('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    remember((exceptionDetails.exception?.description ?? exceptionDetails.text) + '\n');
  });
  await panel.command('Runtime.enable');
  await retry(() => panel.evaluate(`(() => {
    const title = document.querySelector('#tab-title')?.textContent;
    const notice = document.querySelector('#notice')?.textContent;
    if (notice) throw new Error(notice);
    return Boolean(title && title !== 'Checking the active tab…' && document.querySelector('#connect'));
  })()`), 'the sidebar’s first reply from Ainsep’s service worker', 320);
  console.log(`Ainsep opened in ${values['panel-tab'] ? 'an extension tab' : 'the docked sidebar'} in visible Chrome.`);
  await panel.evaluate(`document.querySelector('#settings-tab').click();
    document.querySelector('#agent-settings').open = true;
    document.querySelector('#connect').click()`, true);
  await retry(() => panel.evaluate(`(() => {
    const status = document.querySelector('#connection-status').textContent;
    if (status !== 'Connected' && status !== 'Connecting…') throw new Error(status);
    return status === 'Connected';
  })()`), 'the profile-local Native Messaging companion');
  await panel.evaluate("document.querySelector('#chat-tab').click()");

  mcp = spawn(process.execPath, [companion, 'mcp'], {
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
    const response = await retry(() => replies.get(id), method, 480);
    replies.delete(id);
    if (response.error) throw new Error(response.error.message);
    return response.result;
  }
  async function call(name, args = {}) {
    const response = await rpc('tools/call', { name, arguments: args });
    if (response.isError) throw new Error(response.content?.[0]?.text ?? `${name} failed.`);
    return response.structuredContent;
  }
  const { serverInfo } = await rpc('initialize', {
    protocolVersion: '2025-11-25', clientInfo: { name: 'Ainsep visible demo', version: '1.0.0' },
  });
  assert.equal(serverInfo.version, manifest.version);
  const { tools } = await rpc('tools/list');
  assert.ok(tools.find(({ name }) => name === 'browser_click')?.inputSchema.properties.gesture);
  assert.deepEqual((await call('browser_list_tabs')).tabs, []);
  console.log(`The visible sidebar connected to the native MCP companion and exposed ${tools.length} tools.`);
  if (evidence && browserPid) await captureWindow(browserPid, join(evidence, '00-connected.png'));
  if (values['intercept-fixture']) {
    await navigateUsingFixture(page, origin + '/');
    console.log('Chrome navigated to the loopback fixture using a test-only HTTP response.');
  }
  await retry(async () => {
    const state = await page.evaluate('({ title: document.title, ready: document.readyState, address: location.href })');
    if (state.title === title && state.ready === 'complete' && state.address === origin + '/') return true;
    throw new Error(`Chrome fixture state ${JSON.stringify(state)}. HTTP request arrived: ${fixtureServed}.`);
  }, 'the local fixture', 960);
  if (values['panel-tab']) {
    await retry(() => panel.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const fixture = tabs.find((tab) => tab.url === ${JSON.stringify(origin + '/')});
      if (!fixture) return false;
      await chrome.tabs.update(fixture.id, { active: true });
      return true;
    })()`), 'activate the exact fixture tab through Chrome');
  }
  await retry(() => panel.evaluate(`document.querySelector('#tab-title')?.textContent === ${JSON.stringify(title)}`), 'the sidebar’s active-tab view');
  assert.equal((await call('browser_request_tab')).status, 'waiting_for_user');
  await retry(() => panel.evaluate("document.querySelector('#requests button')?.textContent.includes('MCP session')"), 'the native MCP tab request');
  await panel.evaluate("document.querySelector('#requests button').click()", true);
  const shared = await retry(async () => (await call('browser_list_tabs')).tabs.find((tab) => tab.url === origin + '/'), 'the shared tab in the native MCP');
  const { tabId } = shared;
  const snapshot = await call('browser_snapshot', { tabId });
  assert.equal(snapshot.frames[0].title, title);
  const match = snapshot.frames[0].elements.find(({ label }) => label === 'Apply demo change');
  assert.ok(match?.ref, 'Ainsep found the fixture button through the native MCP snapshot.');
  const action = call('browser_click', { tabId, ref: match.ref, gesture: 'click' });
  void action.catch(() => {});
  await retry(() => panel.evaluate("document.querySelector('#reviews').textContent.includes('Apply demo change')"), 'the sidebar action review');
  assert.equal(await page.evaluate("document.querySelector('output').textContent"), untouched);
  console.log('Native MCP read the page. Chrome waited for sidebar approval before clicking.');
  if (evidence && browserPid) await captureWindow(browserPid, join(evidence, '01-approval.png'));
  await panel.evaluate("[...document.querySelectorAll('#reviews button')].find((button) => button.textContent === 'Allow once').click()", true);
  const receipt = await action;
  assert.equal(receipt.dispatched, true);
  await retry(() => page.evaluate("document.querySelector('output').dataset.trusted === 'true'"), 'Chrome’s trusted page click');
  const pageOutcome = await page.evaluate("document.querySelector('output').textContent");
  assert.ok(pageOutcome.startsWith(changed));

  const facts = { browser: product, extensionVersion: manifest.version,
    panel: values['panel-tab'] ? 'extension-tab' : 'docked-side-panel',
    fixtureResponse: values['intercept-fixture'] ? 'test-intercepted' : 'loopback-http',
    extensionId, nativeMcpTools: tools.length, unchangedBeforeApproval: true, trustedClick: true, pageOutcome };
  console.log(JSON.stringify(facts, null, 2));
  if (evidence) {
    if (!browserPid || !await captureWindow(browserPid, join(evidence, '02-applied.png'))) {
      const image = await page.command('Page.captureScreenshot', { format: 'png', fromSurface: true });
      await writeFile(join(evidence, '02-page-only.png'), Buffer.from(image.data, 'base64'));
    }
    await writeFile(join(evidence, 'result.json'), JSON.stringify(facts, null, 2) + '\n');
    console.log(`Evidence: ${evidence}`);
  }
  if (holdMs) {
    console.log(`Keeping the isolated demo Chrome window open for ${holdMs / 1000} seconds.`);
    await Promise.race([delay(holdMs, undefined, { ref: false }), protocol.closed]);
  }
} catch (error) {
  if (logs) console.error(logs);
  throw error;
} finally {
  mcp?.stdin.end();
  // End only the browser started with this disposable profile.
  if (protocol) {
    void protocol.send('Browser.close').catch(() => {});
    await Promise.race([protocol.closed, delay(1500)]);
  }
  if (browser?.exitCode === null && browser.signalCode === null) {
    browser.kill('SIGTERM');
    await Promise.race([once(browser, 'exit'), delay(1500)]);
  } else if (values['launch-services']) {
    await stopLaunchedBrowser(profile);
  }
  if (mcp?.exitCode === null && mcp.signalCode === null) mcp.kill('SIGTERM');
  protocol?.close();
  fixture.close();
  await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
}
