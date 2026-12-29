import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startChrome } from './chrome.mjs';
import { observeConnection, setNamedProfile, waitForConnectedPanel } from './controls.mjs';
import { startFirefox } from './firefox.mjs';
import { startFixture } from './fixtures.mjs';
import { startMcp } from './mcp.mjs';
import { copyExtension } from './package.mjs';

const adapters = { chrome: startChrome, firefox: startFirefox };

export async function connectBrowser(options) {
  const { browser, packageFiles, runtime, scratch, scenario } = options;
  const profile = join(scratch, 'profile');
  const extension = join(scratch, 'extension');
  const nativeLog = options.discardNativeLog ? '/dev/null' : join(scratch, 'native.stderr');
  const nativePidFile = browser === 'firefox' ? join(scratch, 'native-host.pid') : undefined;
  await mkdir(profile);
  const manifest = await copyExtension(packageFiles, browser, extension);
  await scenario.prepareExtension?.(extension);
  const context = {
    ...options,
    profile,
    extension,
    nativeLog,
    nativePidFile,
    shortCompanionDeadline: scenario.shortCompanionDeadline,
    fakeKeychain: scenario.fakeKeychain,
  };
  const views = await adapters[browser](context, manifest);
  if (!scenario.withoutPanel) {
    views.panel = await views.openPanel();
    // Chrome returns the panel's target before its document has loaded.
    await runtime.waitFor(() => observeConnection(views.panel), 'the sidebar document to load');
    if (views.profile) await setNamedProfile(views.panel, { profile: views.profile, waitFor: runtime.waitFor });
    await waitForConnectedPanel(views.panel, runtime.waitFor);
  }
  return { manifest, views, context };
}

async function openFixture({ fixture, mcp, views, waitFor, dpr }, path) {
  const url = fixture.url(path);
  const existing = await views.pageIds();
  const opened = await mcp.call('browser_open', { url });
  assert.ok(Number.isInteger(opened?.tabId), 'browser_open did not return a tab ID.');
  assert.equal(opened.opened, true, 'browser_open did not open a tab.');
  assert.equal(opened.shared, true, 'browser_open did not share the tab.');
  assert.equal(opened.url, url, 'browser_open reported the wrong page.');
  const page = await views.findPage(url, existing);
  await waitFor(
    () => page.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`),
    'the agent-opened fixture to finish loading',
  );
  assert.equal(await page.evaluate('devicePixelRatio'), dpr, 'The fixture is running at the wrong DPR.');
  return { tabId: opened.tabId, sessionKey: opened.sessionKey, page };
}

export async function startSession(options) {
  const { browser, dpr, packageFiles, runtime, scratch, note } = options;
  const { waitFor } = runtime;
  const fixture = await startFixture(runtime);
  const socketDir = join(scratch, 'ipc');
  const { manifest, views, context } = await connectBrowser({ ...options, socketDir, fixture });
  async function openPeer(engine) {
    const peer = join(scratch, 'peer');
    await mkdir(peer);
    const { views } = await connectBrowser({
      ...options,
      browser: engine,
      scratch: peer,
      socketDir,
      fixture,
      // Distinct browser targets already have separate sockets. A second copy of the same browser needs an alias.
      profileAlias: engine === browser ? 'peer' : undefined,
    });
    return { endpoint: { browser: views.target, profile: views.profile ?? '' }, panel: views.panel };
  }
  const { entry, target, profile } = views;
  const openMcp = (capabilities) =>
    startMcp(context, { entry, target, profile, version: manifest.version, capabilities });
  const mcp = await openMcp();
  const tools = packageFiles.platformTools(browser).map(({ name }) => name);
  assert.deepEqual(
    mcp.tools.map(({ name }) => name),
    tools,
    'The MCP tool list differs from the packaged browser capability profile.',
  );
  return {
    browser,
    dpr,
    mcp,
    openMcp,
    fixture,
    panel: views.panel,
    openPanel: views.openPanel,
    note,
    waitFor,
    openFixture: (path = '/') => openFixture({ fixture, mcp, views, waitFor, dpr }, path),
    worker: views.worker,
    nativeHost: views.nativeHost,
    firefoxEndBackground: views.firefoxEndBackground,
    openPeer,
    findPage: views.findPage,
    endpoint: { browser: views.target, profile: views.profile ?? '' },
  };
}
