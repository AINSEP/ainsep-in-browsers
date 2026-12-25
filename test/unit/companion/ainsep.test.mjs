import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createTabFeatures } from '../../../src/core/controller/tab-features.js';
import { createController } from '../../../src/core/controller/index.js';
import { capabilityProfile } from '../../../src/protocol/capabilities.js';
import { runAssistant } from '../../../src/core/providers.js';
import { ainsepVersion, validateCall } from '../../../src/protocol/tools.js';
import { platformTools } from '../../../src/protocol/capabilities.js';
import { createVisualRecording } from '../../../src/chrome/visual/visual-recording.js';
import { startCompanion } from '../../../src/companion/companion.mjs';
import { serveMcp } from '../../../src/companion/mcp.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';

async function waitFor(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  throw new Error('Timed out waiting for test event.');
}

test('tab ownership, approval, stale references and Stop in one shared controller', async () => {
  const origin = 'https://fixture.test';
  let navigated = false;
  let acted = 0;
  const active = { id: 7, url: origin + '/', title: 'Fixture' };
  const controller = createController({
    browser: {
      tab: async () => active,
      hasAccess: async () => true,
      frames: async () => [{ frameId: 0, documentId: navigated ? 'new' : 'first', documentLifecycle: 'active', url: active.url }],
      runInPage: async (_tabId, _documentId, operation) => {
        if (operation.kind === 'inspect') return { label: 'Add note', role: 'button', signature: 'same' };
        if (operation.kind === 'act') { acted++; return { dispatched: true, observed: 'Added' }; }
        return { title: 'Fixture', elements: [{ ref: operation.snapshotId + ':1', role: 'button', label: 'Add note' }], omitted: false };
      },
    },
  }, { reviewActions: true });
  controller.connect('panel', 'Sidebar');
  controller.connect('agent', 'Agent');
  await controller.share({ owner: 'panel', panel: 'panel', tabId: 7, origin });
  assert.equal((await controller.call('agent', 'browser_list_tabs')).tabs.length, 0);
  await controller.call('agent', 'browser_request_tab');
  await assert.rejects(controller.share({ owner: 'agent', panel: 'panel', tabId: 7, origin }), /already has an owner/);
  await controller.share({ owner: 'agent', panel: 'panel', tabId: 7, origin, transfer: true });
  await assert.rejects(controller.call('panel', 'browser_snapshot', { args: { tabId: 7 } }), /not shared/);
  const snapshot = await controller.call('agent', 'browser_snapshot', { args: { tabId: 7 } });
  const { ref } = snapshot.frames[0].elements[0];

  const click = controller.call('agent', 'browser_click', { args: { tabId: 7, ref } });
  const pending = await waitFor(() => controller.stateFor('panel', active).approvals[0]);
  assert.equal(acted, 0);
  controller.finishApproval(pending.id, true);
  assert.equal((await click).dispatched, true);
  assert.equal(acted, 1);

  navigated = true;
  controller.tabChanged(7, { status: 'loading' });
  const recent = await controller.call('agent', 'browser_snapshot', { args: { tabId: 7 } });
  await assert.rejects(controller.call('agent', 'browser_click', { args: { tabId: 7, ref } }), /Stale/);

  const next = controller.call('agent', 'browser_click', { args: { tabId: 7, ref: recent.frames[0].elements[0].ref } });
  const rejected = assert.rejects(next, /cancelled/);
  await waitFor(() => controller.stateFor('panel', active).approvals[0]);
  controller.stop();
  await rejected;
  assert.equal(acted, 1);
  assert.deepEqual(await controller.call('agent', 'browser_list_tabs'), { tabs: [], paused: true });
});

test('a document check rejects a tab released while Chrome is returning the frame', async () => {
  const origin = 'https://fixture.test';
  const active = { id: 7, url: origin + '/' };
  const frames = [{ frameId: 0, documentId: 'main', documentLifecycle: 'active', url: active.url }];
  let queries = 0;
  let readScope;
  let resume;
  const waiting = new Promise((resolve) => { readScope = resolve; });
  const held = new Promise((resolve) => { resume = resolve; });
  const controller = createController({
    browser: {
      tab: async () => active,
      hasAccess: async () => true,
      frames: async () => {
        if (++queries === 2) {
          readScope();
          await held;
        }
        return frames;
      },
    },
    capture: { screenshot: async () => assert.fail('The released document must not be captured.') },
  });
  controller.connect('panel', 'Sidebar');
  await controller.share({ owner: 'panel', panel: 'panel', tabId: 7, origin });
  const screenshot = assert.rejects(controller.call('panel', 'browser_screenshot', { args: { tabId: 7 } }), /page or session changed/);
  await waiting;
  controller.release(7);
  resume();
  await screenshot;
});

test('opening a tab does not grant it after the parent tab is released', async () => {
  const origin = 'https://fixture.test';
  const parent = { id: 7, url: origin + '/', status: 'complete' };
  const child = { id: 8, url: origin + '/child', status: 'complete' };
  let checkChild;
  let resume;
  const waiting = new Promise((resolve) => { checkChild = resolve; });
  const held = new Promise((resolve) => { resume = resolve; });
  const controller = createController({
    browser: {
      tab: async (id) => id === child.id ? child : parent,
      hasAccess: async (url) => {
        if (url.pathname === '/child') {
          checkChild();
          await held;
        }
        return true;
      },
      openTab: async () => child,
      groupTab: async () => assert.fail('The released tab operation must not group the child.'),
    },
  });
  controller.connect('panel', 'Sidebar');
  await controller.share({ owner: 'panel', panel: 'panel', tabId: 7, origin });
  const opened = controller.call('panel', 'browser_tab', { args: { tabId: 7, action: 'open', url: child.url } });
  await waiting;
  controller.release(7);
  resume();
  const result = await opened;
  assert.equal(result.opened, true);
  assert.equal(result.shared, false);
  assert.deepEqual((await controller.call('panel', 'browser_list_tabs')).tabs, []);
});

test('native framing and MCP advertise and route validated calls', async (t) => {
  const dir = await mkdtemp('/tmp/ainsep-unit-');
  const socket = dir + '/test.sock';
  const browserIn = new PassThrough();
  const browserOut = new PassThrough();
  const mcpIn = new PassThrough();
  const mcpOut = new PassThrough();
  const chromeMessages = [];
  const replies = new Map();
  readMessages(browserOut, {
    native: true, onError: assert.fail,
    onMessage: (message) => {
      chromeMessages.push(message);
      if (message.type === 'hello') {
        const ready = encodeMessage({ type: 'ready', version: message.version }, true);
        browserIn.write(ready.subarray(0, 2));
        browserIn.write(ready.subarray(2));
      }
      if (message.type === 'call') {
        browserIn.write(encodeMessage({ type: 'result', id: message.id, result: { tabs: [] } }, true));
      }
    },
  });
  readMessages(mcpOut, { onError: assert.fail, onMessage: (message) => replies.set(message.id, message) });
  let closeCompanion;
  const closed = new Promise((resolve) => { closeCompanion = resolve; });
  const companion = await startCompanion({ input: browserIn, output: browserOut, socket, onClose: closeCompanion });
  const mcp = serveMcp({ input: mcpIn, output: mcpOut, socket });
  t.after(async () => { mcp.close(); companion.close(); await closed; await rm(dir, { recursive: true, force: true }); });
  const rpc = async (id, method, params) => {
    mcpIn.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
    return (await waitFor(() => replies.get(id))).result;
  };
  const initialized = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'example-mcp-client', version: '1.0.0' } });
  assert.equal(initialized.protocolVersion, '2025-06-18');
  assert.equal(initialized.serverInfo.version, ainsepVersion);
  assert.equal((await rpc(2, 'tools/list')).tools.length, platformTools('chrome').length);
  assert.equal((await rpc(3, 'tools/call', { name: 'browser_snapshot', arguments: { tabId: 1, code: 'x' } })).isError, true);
  const invalidPattern = await rpc('pattern', 'tools/call', { name: 'browser_find', arguments: { tabId: 7, pattern: '(' } });
  assert.equal(invalidPattern.isError, true);
  assert.deepEqual(invalidPattern.structuredContent, { code: 'INVALID_PATTERN', retryable: false });
  assert.deepEqual((await rpc(4, 'tools/call', { name: 'browser_list_tabs' })).structuredContent, { tabs: [] });
  await rpc(5, 'tools/call', { name: 'browser_screenshot', arguments: { tabId: 7, imageBytes: 128_000 } });
  await rpc(6, 'tools/call', { name: 'browser_screenshot', arguments: { tabId: 7 } });
  await rpc(7, 'tools/call', { name: 'browser_screenshot', arguments: { tabId: 7, imageBytes: 4000 } });
  await rpc(8, 'initialize', { clientInfo: { name: 'Fixture' } });
  await rpc(9, 'tools/call', { name: 'browser_screenshot', arguments: { tabId: 7, imageBytes: 128_000 } });
  const calls = chromeMessages.filter((message) => message.type === 'call');
  assert.equal(calls.length, 5, 'valid list and screenshot calls reach the host');
  assert.deepEqual(calls[1].args, { tabId: 7, imageBytes: 128_000 }, 'the client gets the requested image budget');
  assert.deepEqual(calls[2].args, { tabId: 7 }, 'an omitted image budget uses the browser default');
  assert.deepEqual(calls[3].args, { tabId: 7, imageBytes: 4000 }, 'clients retain smaller requested limits');
  assert.deepEqual(calls[4].args, { tabId: 7, imageBytes: 128_000 }, 'other clients retain their requested limits');
});

test('the sidebar returns browser observations through a provider tool round trip', async () => {
  const replies = [
    { choices: [{ message: { tool_calls: [{ id: 'call-1', type: 'function',
      function: { name: 'browser_snapshot', arguments: '{"tabId":7}' } }] } }] },
    { choices: [{ message: { content: 'The page has one visible button.' } }] },
  ];
  const output = [];
  await runAssistant({ capabilities: capabilityProfile('chrome') }, {
    config: { provider: 'openai', model: 'fixture', endpoint: 'http://127.0.0.1:5555/chat/completions', key: '' },
    prompt: 'What is on the page?', history: [], signal: new AbortController().signal,
    fetcher: async (_url, options) => {
      if (replies.length === 1) {
        const toolResponse = JSON.parse(options.body).messages.at(-1);
        assert.equal(toolResponse.tool_call_id, 'call-1');
        assert.deepEqual(JSON.parse(toolResponse.content), { visibleButtons: 1 });
      }
      return Response.json(replies.shift());
    },
    call: async (name, args) => {
      assert.equal(name, 'browser_snapshot');
      assert.deepEqual(args, { tabId: 7 });
      return { visibleButtons: 1 };
    },
    onText: (text) => output.push(text), onTool: () => {},
  });
  assert.deepEqual(output, ['The page has one visible button.']);
});

test('keyboard, scroll, history and screenshot inputs accept their documented values', () => {
  const ref = '00000000-0000-0000-0000-000000000000:1';
  assert.deepEqual(validateCall('browser_press', { tabId: 7, ref, key: 'Enter' }), { tabId: 7, ref, key: 'Enter' });
  assert.deepEqual(validateCall('browser_scroll', { tabId: 7, direction: 'down' }), { tabId: 7, direction: 'down' });
  assert.deepEqual(validateCall('browser_history', { tabId: 7, direction: 'reload' }), { tabId: 7, direction: 'reload' });
  assert.throws(() => validateCall('browser_press', { tabId: 7, ref, key: 'Control+C' }), /Invalid key/);
  const scroll = { tabId: 7, direction: 'down', pixels: 12_000 };
  assert.equal(validateCall('browser_scroll', scroll), scroll);
  assert.throws(() => validateCall('browser_history', { tabId: 7, direction: 'external' }), /Invalid direction/);
  assert.throws(() => validateCall('browser_screenshot', { tabId: 7, imageBytes: 3999 }), /Invalid imageBytes/);
  const region = { x: 30, y: 40, width: 60, height: 80 };
  assert.deepEqual(validateCall('browser_screenshot', { tabId: 7, region }), { tabId: 7, region });
  assert.throws(() => validateCall('browser_screenshot', { tabId: 7, region: { ...region, width: 0 } }), /Invalid region/);
  assert.throws(() => validateCall('browser_click', { tabId: 7, ref, gesture: 'triple' }), /Invalid gesture/);
});

test('visual frames stay with the requesting sidebar and are discarded after the tab leaves scope', async () => {
  let onSite = true;
  const features = createTabFeatures(new AbortController().signal);
  let completeFrame;
  const frameReady = new Promise((resolve) => { completeFrame = resolve; });
  const badges = [];
  let closed = 0;
  const recording = createVisualRecording({
    browser: {
      activeTab: async () => ({ id: 7 }),
    },
    capture: {
      open: async () => ({ frame: () => frameReady, close: async () => { closed++; } }),
    },
    controller: { visualScope: async () => ({
      origin: 'https://site.test', documentId: 'doc', features, capture: (run) => run(),
      check: async () => { if (!onSite) throw new Error('The recorded tab navigated.'); },
    }) },
    ui: {
      setBadge: async (_tabId, text) => { badges.push(text); },
      setBadgeColor: async () => {},
    },
  }, { onChange: () => {} });
  const { id } = await recording.start({ panel: 'sidebar', tabId: 7, windowId: 1 });
  assert.deepEqual(badges, ['REC']);
  await assert.rejects(recording.frame('another-sidebar', id), /recording ended/);
  const capture = recording.frame('sidebar', id);
  await new Promise((resolve) => setImmediate(resolve));
  onSite = false;
  completeFrame({ data: 'payload' });
  await assert.rejects(capture, /tab navigated/);
  assert.equal(closed, 1);
  assert.equal(recording.active(), false);
  assert.deepEqual(badges, ['REC', '']);
});
