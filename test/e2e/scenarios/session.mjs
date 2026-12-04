import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startChrome } from './chrome.mjs';
import { connectPanel } from './controls.mjs';
import { startFirefox } from './firefox.mjs';
import { fixtureTitle, startFixture } from './fixtures.mjs';
import { startMcp } from './mcp.mjs';
import { copyExtension } from './package.mjs';

const adapters = { chrome: startChrome, firefox: startFirefox };

export async function startSession(options) {
  const { browser, dpr, packageFiles, runtime, scratch, note } = options;
  const { waitFor } = runtime;
  const profile = join(scratch, 'profile');
  const extension = join(scratch, 'extension');
  const socketDir = join(scratch, 'ipc');
  const nativeLog = join(scratch, 'native.stderr');
  await mkdir(profile);
  const manifest = await copyExtension(packageFiles, browser, extension);
  const fixture = await startFixture(runtime);
  const context = { ...options, fixture, profile, extension, socketDir, nativeLog };
  const views = await adapters[browser](context, manifest);
  await connectPanel(views.panel, { profile: views.profile, waitFor });
  const mcp = await startMcp(context, { target: views.target, profile: views.profile, version: manifest.version });
  assert.deepEqual(
    mcp.tools.map(({ name }) => name),
    packageFiles.platformTools(browser).map(({ name }) => name),
    'The MCP tool list differs from the packaged browser capability profile.',
  );
  async function openFixture() {
    const url = fixture.url('/');
    const opened = await mcp.call('browser_open', { url });
    assert.ok(Number.isInteger(opened?.tabId), 'browser_open did not return a tab ID.');
    assert.equal(opened.opened, true, 'browser_open did not open a tab.');
    assert.equal(opened.shared, true, 'browser_open did not share the tab.');
    assert.equal(opened.url, url, 'browser_open reported the wrong page.');
    const page = await views.findPage(url);
    await waitFor(
      () => page.evaluate(`document.readyState === 'complete' && document.title === ${JSON.stringify(fixtureTitle)}`),
      'the agent-opened fixture to finish loading',
    );
    assert.equal(await page.evaluate('devicePixelRatio'), dpr, 'The fixture is running at the wrong DPR.');
    return { tabId: opened.tabId, page };
  }
  return { browser, dpr, mcp, fixture, panel: views.panel, note, waitFor, openFixture };
}
