import assert from 'node:assert/strict';
import { observeConnection } from '../controls.mjs';
import { panelRequest } from '../../panel-request.mjs';

const prompt = 'Report the background wake fixture';
const reply = 'The local fixture answered after the wake.';

async function startChat({ panel, fixture, waitFor }) {
  let requests = 0;
  fixture.model.handle = async (request, response) => {
    for await (const chunk of request) void chunk;
    // Suspend during a live request. The restored task makes a second request to this same local provider.
    if (++requests === 1) return;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  };
  const request = (type, args) => panelRequest(panel.evaluate, type, args);
  await request('key-save', {
    name: 'Fixture',
    model: 'fixture',
    provider: 'openai',
    endpoint: fixture.url('/mock-model'),
    key: 'fixture-key',
  });
  await request('start-chat', { prompt });
  await waitFor(() => requests === 1, 'the chat request to reach the local provider');
}

async function stopAndWake({ firefoxEndBackground, nativeHost, waitFor, panel }) {
  const pid = await nativeHost.pid();
  assert.equal(await firefoxEndBackground(), 'stopped');
  await waitFor(
    async () => (await observeConnection(panel)) === 'Connected' && (await nativeHost.pid()) !== pid,
    'the same sidebar to reconnect to a replacement native host',
  );
  await waitFor(async () => {
    const { chat } = await panelRequest(panel.evaluate, 'state');
    return chat?.messages.some(({ text }) => text === reply);
  }, 'the restored in-flight chat to reach another reply');
}

async function verifyMenu({ panel, waitFor }, page) {
  await panel.evaluate(`(() => {
    browser.contextMenus.onShown.addListener(({ menuIds }) => { window.fixtureMenuIds = menuIds; });
  })()`);
  await page.click('p', { contextMenu: true });
  const menu = await waitFor(
    () => panel.evaluate('window.fixtureMenuIds'),
    'the extension entries in the native page menu',
  );
  assert.ok(menu.includes('ainsep-send-page-picture'));
  await page.escape();
}

async function run(session) {
  const { openFixture, mcp, panel, fixture, waitFor } = session;
  const { tabId, sessionKey, page } = await openFixture('/reports');
  const call = (action, args) => mcp.call('browser_shortcuts', { action, ...args });
  const { id: shortcutId } = await call('create_check', {
    tabId,
    name: 'Report ready',
    phrase: 'Ready to download',
    minutes: 60,
  });
  const alarm = JSON.stringify(`ainsep.workflow.${shortcutId}`);
  await startChat(session);
  await stopAndWake(session);

  const restored = await mcp.call('browser_request_tab', { sessionKey });
  assert.ok(restored.tabs.some((tab) => tab.tabId === tabId && tab.shared));
  assert.match((await mcp.call('browser_page_text', { tabId })).text, /Report/);
  assert.equal(
    (await mcp.call('browser_handoff', { tabId, action: 'done', message: 'The fixture has resumed.' })).alerted,
    true,
  );
  await verifyMenu(session, page);
  await waitFor(() => panel.evaluate(`browser.alarms.get(${alarm})`), 'the scheduled check to be registered again');
  fixture.setReportReady(true);
  await panel.evaluate(`browser.alarms.create(${alarm}, { when: Date.now() })`);
  await waitFor(
    async () => (await call('get', { shortcutId })).outcome?.matched,
    'an alarm to run the saved check after wake',
  );

  const record = await openFixture('/workflow-record-fixture');
  const { recordingId } = await call('record_start', { tabId: record.tabId });
  await mcp.call('browser_click', { tabId: record.tabId, selector: '#prepare' });
  const saved = await call('record_save', { recordingId, name: 'Record after wake' });
  assert.equal((await call('get', { shortcutId: saved.id })).steps[0].action, 'click');
}

export const firefoxBackgroundWake = {
  id: 'firefox-background-wake',
  title: 'Restore the Firefox companion, sidebar chat, agent shares and schedules after ending the event page',
  browsers: ['firefox'],
  dpr: [1],
  fakeKeychain: true,
  run,
};
