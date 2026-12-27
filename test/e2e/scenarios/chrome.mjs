import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { selectTestChromium } from '../../../scripts/test-browser.mjs';
import { pointAt } from './controls.mjs';
import { configureNativeLauncher } from './package.mjs';
import { pageExpression } from './page-check.mjs';
import { openBrowserRpc } from './rpc.mjs';
import { waitForSpawn } from './runtime.mjs';

const target = 'chrome-for-testing';

function chromeArgs({ profile, extension, dpr, scenario }) {
  return [
    '--headless=new',
    '--disable-gpu',
    '--enable-logging=stderr',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-component-update',
    '--disable-sync',
    // Only the native-capable scenario opts into Chrome’s experimental WebMCP consumer API.
    ...(scenario.webMcp ? ['--enable-blink-features=WebMCP,WebMCPShared,WebMCPv2'] : []),
    '--no-proxy-server',
    '--window-size=1280,800',
    `--force-device-scale-factor=${dpr}`,
    // Chrome refuses to start its sandbox as root.
    ...(process.getuid() === 0 ? ['--no-sandbox'] : []),
    // Linux scrollbars otherwise take up viewport space in captures.
    ...(process.platform === 'linux' ? ['--hide-scrollbars'] : []),
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
    'about:blank',
  ];
}

function unpackedId(manifest, extension) {
  const identity = manifest.key ? Buffer.from(manifest.key, 'base64') : extension;
  const digest = createHash('sha256').update(identity).digest('hex');
  // Chrome uses the first 128 hash bits, mapping hexadecimal digits to letters a–p.
  return [...digest.slice(0, 32)].map((digit) => 'abcdefghijklmnop'[Number.parseInt(digit, 16)]).join('');
}

async function attach(send, targetId) {
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  return chromePage(send, sessionId);
}

export function chromePage(send, sessionId) {
  const command = (method, params) => send(method, params, { sessionId });
  async function evaluate(expression) {
    const { exceptionDetails, result } = await command('Runtime.evaluate', {
      expression: pageExpression(expression),
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) {
      const message = exceptionDetails.exception?.description?.split('\n', 1)[0] ?? exceptionDetails.text;
      throw new Error(message);
    }
    return result.value;
  }
  async function click(selector, options) {
    const point = await evaluate(pointAt(selector, options));
    const event = { ...point, button: 'left', clickCount: 1 };
    await command('Input.dispatchMouseEvent', { ...event, type: 'mousePressed' });
    await command('Input.dispatchMouseEvent', { ...event, type: 'mouseReleased' });
  }
  return { command, evaluate, click };
}

async function startProtocol(executable, session) {
  const { runtime, profile } = session;
  const args = [...(session.extraChromeArgs ?? []), ...chromeArgs(session)];
  const child = runtime.launch(executable, args, { ...session.childOptions, stdio: ['ignore', 'ignore', 'pipe'] });
  await waitForSpawn(child, runtime.signal);
  const [port, endpoint] = (
    await runtime.startup(
      child,
      () => readFile(join(profile, 'DevToolsActivePort'), 'utf8'),
      'Chrome Debugging startup',
    )
  )
    .trim()
    .split('\n');
  // Accept only the loopback browser endpoint written by the disposable Chrome profile.
  assert.match(port, /^\d+$/);
  assert.match(endpoint, /^\/devtools\/browser\/[a-f0-9-]+$/);
  return openBrowserRpc(`ws://127.0.0.1:${port}${endpoint}`, runtime, session.onBrowserEvent);
}

async function openTargets(send, { manifest, extensionId, session }) {
  const { runtime } = session;
  const findTarget = async (predicate) => (await send('Target.getTargets')).targetInfos.find(predicate);
  const origin = `chrome-extension://${extensionId}`;
  const findWorker = () =>
    runtime.waitFor(
      () =>
        findTarget(
          (entry) => entry.type === 'service_worker' && entry.url === `${origin}/${manifest.background.service_worker}`,
        ),
      'the packaged Chrome service worker',
    );
  await findWorker();
  async function openPanel() {
    const { targetId } = await send('Target.createTarget', {
      url: `${origin}/${manifest.side_panel.default_path}`,
      background: true,
    });
    const panel = await attach(send, targetId);
    return {
      ...panel,
      close: () => send('Target.closeTarget', { targetId }),
      isOpen: async () => Boolean(await findTarget((entry) => entry.targetId === targetId)),
    };
  }
  const pageIds = async () => new Set((await send('Target.getTargets')).targetInfos.map(({ targetId }) => targetId));
  async function findPage(url, existing = new Set()) {
    const { targetId } = await runtime.waitFor(
      () => findTarget((entry) => entry.type === 'page' && entry.url === url && !existing.has(entry.targetId)),
      'the agent-opened Chrome tab',
    );
    return attach(send, targetId);
  }
  return {
    pageIds,
    findPage,
    openPanel,
    worker: async () => attach(send, (await findWorker()).targetId),
  };
}

async function writePreferences({ profile, scratch, scenario }) {
  const defaultProfile = join(profile, 'Default');
  await mkdir(defaultProfile);
  const preferences = {
    // A CDP download override bypasses extensions' filename suggestions. Use the disposable profile's directory.
    download: { default_directory: scratch, prompt_for_download: false },
    // Local fixtures exercise consecutive synthetic downloads without an interactive Chrome permission bubble.
    profile: { default_content_setting_values: { automatic_downloads: 1 } },
    // A command-line extension is treated as an unpacked install on reload, which requires Developer mode.
    ...(scenario.reloadExtension && { extensions: { ui: { developer_mode: true } } }),
  };
  await writeFile(join(defaultProfile, 'Preferences'), JSON.stringify(preferences));
}

async function registerHost(session, { extensionId, profileAlias }) {
  const { packageFiles, profile, scratch } = session;
  const { installPlan, registerBrowser } = packageFiles.install;
  const plan = installPlan({
    extensionId,
    entry: packageFiles.entry,
    home: scratch,
    browser: target,
    profile: profileAlias,
    userDataDir: profile,
  });
  const { entry } = await registerBrowser(plan);
  await configureNativeLauncher(plan.launcher, entry, session);
  return entry;
}

export async function startChrome(session, manifest) {
  const executable = await selectTestChromium(session.chromeExecutable, session.chromeSelectionOptions);
  const { extension, profileAlias, scenario } = session;
  const extensionId = unpackedId(manifest, extension);
  const entry = await registerHost(session, { extensionId, profileAlias });
  if (scenario.reconnectProfile) await registerHost(session, { extensionId, profileAlias: scenario.reconnectProfile });
  await writePreferences(session);
  const send = await startProtocol(executable, session);
  const views = await openTargets(send, { manifest, extensionId, session });
  return { ...views, entry, target, profile: session.profileAlias, browserCommand: send };
}
