import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pointAt } from './controls.mjs';
import { installPdfPicker } from './firefox-pdf.mjs';
import { configureNativeLauncher } from './package.mjs';
import { pageExpression } from './page-check.mjs';
import { openBrowserRpc } from './rpc.mjs';
import { waitForSpawn } from './runtime.mjs';

async function registerHost(session, extensionId, profile = session.profileAlias) {
  const { packageFiles, scratch } = session;
  const { installPlan, registerBrowser } = packageFiles.install;
  // Firefox looks up native hosts in its home directory. Use the disposable session directory.
  const plan = installPlan({ extensionId, entry: packageFiles.entry, profile, browser: 'firefox', home: scratch });
  const { entry } = await registerBrowser(plan);
  await configureNativeLauncher(plan.launcher, entry, session);
  return { profile, entry };
}

async function writePreferences({ profile, dpr, scratch }, { extensionId, extensionUuid }) {
  const downloads = join(scratch, 'downloads');
  await mkdir(downloads);
  const preferences = {
    // Firefox uses a custom download directory only when folderList is 2.
    'browser.download.folderList': 2,
    'browser.download.dir': downloads,
    'browser.download.useDownloadDir': true,
    'extensions.webextensions.uuids': JSON.stringify({ [extensionId]: extensionUuid }),
    'browser.shell.checkDefaultBrowser': false,
    'browser.aboutwelcome.enabled': false,
    'browser.startup.page': 0,
    'browser.startup.homepage_override.mstone': 'ignore',
    'dom.ipc.processPrelaunch.enabled': false,
    'layout.css.devPixelsPerPx': String(dpr),
  };
  const lines = Object.entries(preferences).map(
    ([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`,
  );
  await writeFile(join(profile, 'user.js'), lines.join('\n') + '\n');
}

function launchDriver({ runtime, scratch }, executable) {
  const child = runtime.launch(
    executable,
    ['--host', '127.0.0.1', '--port', '0', '--websocket-port', '0', '--allow-system-access'],
    { env: { ...process.env, HOME: scratch }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  function remember(chunk) {
    // Keep enough of geckodriver's startup output to read its assigned loopback port.
    output = (output + chunk).slice(-8192);
  }
  child.stderr.on('data', remember);
  child.stdout.on('data', (chunk) => {
    remember(chunk);
    runtime.remember(chunk);
  });
  const address = () => output.match(/Listening on (127\.0\.0\.1:\d+)/)?.[1];
  return { child, address };
}

async function createDriverSession(address, { profile, executable, runtime, scenario, scratch }) {
  const args = ['--headless', '--no-remote', '--profile', profile, '--width', '1280', '--height', '800'];
  const alwaysMatch = {
    browserName: 'firefox',
    webSocketUrl: true,
    // WebDriver closes page dialogs by default, so a scenario about an open dialog has to opt out.
    ...(scenario.keepsDialogs && { unhandledPromptBehavior: { default: 'ignore', beforeUnload: 'ignore' } }),
    'moz:firefoxOptions': { binary: executable, args },
  };
  const sessionsUrl = `http://${address}/session`;
  const response = await fetch(sessionsUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ capabilities: { alwaysMatch } }),
    signal: runtime.signal,
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(`geckodriver session failed: ${value.message}`);
  const url = `${sessionsUrl}/${value.sessionId}`;
  runtime.defer(async () => {
    // Allow Firefox's content processes time to exit before forcing the process group down.
    const result = await fetch(url, {
      method: 'DELETE',
      signal: AbortSignal.timeout(12_000),
    });
    if (!result.ok) throw new Error(`geckodriver could not close its session (HTTP ${result.status}).`);
  });
  if (scenario.pdfPicker) await installPdfPicker(url, { scratch, signal: runtime.signal });
  return { url, websocket: value.capabilities.webSocketUrl };
}

function firefoxChromeContext(url, signal) {
  async function command(endpoint, body) {
    const response = await fetch(url + endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(value.message);
    return value;
  }
  return async (script, args) => {
    await command('/moz/context', { context: 'chrome' });
    try {
      return await command('/execute/async', { script, args });
    } finally {
      await command('/moz/context', { context: 'content' });
    }
  };
}

async function startProtocol(session) {
  const { runtime } = session;
  const driver = process.env.AINSEP_GECKODRIVER;
  if (!driver) throw new Error('Set AINSEP_GECKODRIVER to the geckodriver executable.');
  const executable = process.env.AINSEP_FIREFOX ?? '/Applications/Firefox.app/Contents/MacOS/firefox';
  const { child, address } = launchDriver(session, driver);
  await waitForSpawn(child, runtime.signal);
  const endpoint = await runtime.startup(child, address, 'geckodriver to listen');
  const { url, websocket } = await createDriverSession(endpoint, { ...session, executable: resolve(executable) });
  assert.equal(new URL(websocket).hostname, '127.0.0.1', 'Expected a loopback WebDriver BiDi endpoint.');
  const send = await openBrowserRpc(websocket, runtime);
  return { send, chromeContext: firefoxChromeContext(url, runtime.signal) };
}

function sendEscape(send, context) {
  return send('input.performActions', {
    context,
    actions: [
      {
        type: 'key',
        id: 'keyboard',
        actions: [
          // WebDriver's private-use key code for Escape dismisses the native menu.
          { type: 'keyDown', value: '\uE00C' },
          { type: 'keyUp', value: '\uE00C' },
        ],
      },
    ],
  });
}

function bindContext(send, context) {
  const navigate = (url) => send('browsingContext.navigate', { context, url, wait: 'complete' });
  async function evaluate(expression) {
    // Transfer JSON by value so BiDi and CDP expose the same plain data to the scenarios.
    const result = await send('script.evaluate', {
      target: { context },
      expression: `(async () => JSON.stringify(await ${pageExpression(expression)}))()`,
      awaitPromise: true,
    });
    if (result.type === 'exception') throw new Error(result.exceptionDetails.text);
    return result.result.type === 'undefined' ? undefined : JSON.parse(result.result.value);
  }
  async function click(selector, options) {
    const { x, y } = await evaluate(pointAt(selector, options));
    const button = options?.contextMenu ? 2 : 0;
    await send('input.performActions', {
      context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', origin: 'viewport', x, y },
            { type: 'pointerDown', button },
            { type: 'pointerUp', button },
          ],
        },
      ],
    });
  }
  async function watchPrompt() {
    let opened;
    const event = 'browsingContext.userPromptOpened';
    send.on(event, (params) => {
      if (params.context === context) opened = params;
    });
    await send('session.subscribe', { events: [event], contexts: [context] });
    return () => opened;
  }
  const answerPrompt = (accept) => send('browsingContext.handleUserPrompt', { context, accept });
  return {
    evaluate,
    click,
    navigate,
    watchPrompt,
    answerPrompt,
    escape: () => sendEscape(send, context),
    close: () => send('browsingContext.close', { context }),
  };
}

async function openContext(send, url) {
  const { context } = await send('browsingContext.create', { type: 'tab' });
  const page = bindContext(send, context);
  await page.navigate(url);
  return page;
}

function nativeHost({ nativePidFile }, { entry, profile }) {
  async function pid() {
    const value = Number(await readFile(nativePidFile, 'utf8'));
    assert.ok(Number.isSafeInteger(value) && value > 1, 'The Firefox launcher did not record a valid native host PID.');
    return value;
  }
  function terminate(value) {
    // The launcher execs Node under the same PID. Check that it still belongs to this disposable session.
    const args = execFileSync('ps', ['-ww', '-p', String(value), '-o', 'command='], { encoding: 'utf8' });
    assert.ok(
      args.includes(entry) && args.includes('native-firefox') && (!profile || args.includes(`--profile ${profile}`)),
      'The PID from the Firefox launcher no longer belongs to this scenario native host.',
    );
    process.kill(value, 'SIGTERM');
  }
  return { pid, terminate };
}

export async function startFirefox(session, manifest) {
  const extensionId = manifest.browser_specific_settings.gecko.id;
  const extensionUuid = randomUUID();
  await writePreferences(session, { extensionId, extensionUuid });
  const { profile, entry } = await registerHost(session, extensionId);
  if (session.scenario.reconnectProfile) await registerHost(session, extensionId, session.scenario.reconnectProfile);
  const { send, chromeContext } = await startProtocol(session);
  const installed = await send('webExtension.install', { extensionData: { type: 'path', path: session.extension } });
  assert.equal(installed.extension, extensionId, 'Firefox installed an unexpected extension.');
  const openPanel = () =>
    openContext(send, `moz-extension://${extensionUuid}/${manifest.sidebar_action.default_panel}`);
  const pageIds = async () =>
    new Set((await send('browsingContext.getTree', {})).contexts.map(({ context }) => context));
  async function findPage(url, existing = new Set()) {
    const { context } = await session.runtime.waitFor(async () => {
      const { contexts } = await send('browsingContext.getTree', {});
      return contexts.find((entry) => entry.url === url && !existing.has(entry.context));
    }, 'the agent-opened Firefox tab');
    return bindContext(send, context);
  }
  return {
    pageIds,
    findPage,
    openPanel,
    entry,
    target: 'firefox',
    profile,
    nativeHost: nativeHost(session, { entry, profile }),
    firefoxEndBackground: () =>
      chromeContext(
        `
      const [id, done] = arguments;
      const extension = WebExtensionPolicy.getByID(id).extension;
      extension.terminateBackground({ ignoreDevToolsAttached: true, disableResetIdleForTest: true })
        .then(() => done(extension.backgroundState), (error) => done(error.message));
    `,
        [extensionId],
      ),
  };
}
