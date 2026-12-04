import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { startChrome } from './chrome.mjs';
import { activateFixture, connectPanel, panelControls } from './controls.mjs';
import { startFirefox } from './firefox.mjs';
import { fixtureTitle, startFixture } from './fixtures.mjs';
import { startMcp } from './mcp.mjs';
import { copyExtension } from './package.mjs';

const adapters = { chrome: startChrome, firefox: startFirefox };

// Agents get the fixture tab through browser_open once it exists. Until then the panel grants
// the MCP session's tab request, which the autonomous model removes.
function tabHelpers({ fixture, mcp, panel, waitFor }) {
  async function grantFixture() {
    const request = await mcp.call('browser_request_tab');
    assert.equal(request.status, 'waiting_for_user', 'A tab request must wait for a user grant.');
    await panel.approveShare();
    return waitFor(async () => {
      const notice = await panel.evaluate("document.querySelector('#notice')?.textContent");
      if (notice) throw new Error(notice);
      const { tabs } = await mcp.call('browser_list_tabs');
      return tabs.find(({ url }) => url === fixture.url('/'));
    }, 'the fixture tab to appear in browser_list_tabs');
  }
  async function openFixture() {
    if (!mcp.tools.some(({ name }) => name === 'browser_open')) return grantFixture();
    const opened = await mcp.call('browser_open', { url: fixture.url('/') });
    assert.ok(Number.isInteger(opened?.tabId), 'browser_open did not return a tab ID.');
    return opened;
  }
  return { openFixture };
}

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
  await waitFor(
    () =>
      views.page.evaluate(`location.href === ${JSON.stringify(fixture.url('/'))}
        && document.readyState === 'complete' && document.title === ${JSON.stringify(fixtureTitle)}`),
    'the fixture page to load',
  );
  assert.equal(await views.page.evaluate('devicePixelRatio'), dpr, 'The fixture is running at the wrong DPR.');
  await connectPanel(views.panel, { profile: views.profile, waitFor });
  await activateFixture(views.panel, fixture.url('/'), waitFor);
  const mcp = await startMcp(context, { target: views.target, profile: views.profile, version: manifest.version });
  assert.deepEqual(
    mcp.tools.map(({ name }) => name),
    packageFiles.platformTools(browser).map(({ name }) => name),
    'The MCP tool list differs from the packaged browser capability profile.',
  );
  const panel = panelControls(views.panel, waitFor);
  const session = { browser, dpr, mcp, fixture, page: views.page, panel, note, waitFor };
  return { ...session, ...tabHelpers(session) };
}
