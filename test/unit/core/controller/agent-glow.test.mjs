import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, owner, ref, tabId } from './fixture.mjs';

const agent = 'agent:fixture';

async function grantToAgent({ controller, share }) {
  controller.connect(agent, 'MCP session 1');
  await controller.call(agent, 'browser_request_tab');
  await share({ owner: agent, transfer: true });
}

function callAgent(controller, name, args = {}) {
  return controller.call(agent, name, { args: { tabId, ...args } });
}

test('a manually shared MCP tab joins the group and gets a glow through navigation and release', async (t) => {
  const setAgentGlow = t.mock.fn(async () => {});
  const groupTab = t.mock.fn(async () => true);
  const env = await controllerFixture(t, { browser: { setAgentGlow, groupTab } });
  const { controller, root, tab } = env;
  const modes = () => setAgentGlow.mock.calls.map(({ arguments: args }) => args);
  assert.deepEqual(modes(), [], 'the sidebar share has no indicator');
  await grantToAgent(env);
  assert.deepEqual(groupTab.mock.calls[0].arguments, [tab, agent, 'MCP session 1']);
  controller.frameChanged({ ...root, tabId, frameId: 3 });
  controller.frameChanged({ ...root, tabId, documentId: 'new-root' });
  assert.deepEqual(modes(), [
    [tabId, 'idle'],
    [tabId, 'idle'],
  ]);
  await assert.rejects(env.call('browser_snapshot'), /not shared/);
  assert.equal(setAgentGlow.mock.callCount(), 2, 'a call from another owner cannot pulse the indicator');
  await callAgent(controller, 'browser_release_tab');
  controller.frameChanged({ ...root, tabId, documentId: 'later-root' });
  assert.deepEqual(modes().at(-1), [tabId, 'off']);
  assert.equal(setAgentGlow.mock.callCount(), 3);
});

test('an opened MCP tab pulses during a tool call and loses the indicator on disconnect', async (t) => {
  const setAgentGlow = t.mock.fn(async () => {});
  const groupTab = t.mock.fn(async () => true);
  const env = await controllerFixture(t, { browser: { setAgentGlow, groupTab } });
  const { browser, controller, tab, root } = env;
  const background = { id: 8, url: origin + '/opened', windowId: 1 };
  browser.openBackgroundTab = async () => background;
  browser.tab = async (id) => (id === tabId ? tab : background);
  root.url = background.url;
  const probing = Promise.withResolvers();
  const pause = Promise.withResolvers();
  const original = browser.runInPage;
  browser.runInPage = async (...args) => {
    probing.resolve();
    await pause.promise;
    return original(...args);
  };
  controller.connect(agent, 'MCP session 1');
  const opened = await controller.call(agent, 'browser_open', { args: { url: background.url } });
  assert.deepEqual(opened, { tabId: 8, url: background.url, opened: true, shared: true, grouped: true });
  const pending = callAgent(controller, 'browser_snapshot', { tabId: 8 });
  await probing.promise;
  controller.frameChanged({ ...root, tabId: 8 });
  controller.disconnect(agent);
  pause.resolve();
  await assert.rejects(pending, /page changed/);
  assert.deepEqual(
    setAgentGlow.mock.calls.map(({ arguments: args }) => args),
    [
      [8, 'idle'],
      [8, 'active'],
      [8, 'active'],
      [8, 'off'],
    ],
  );
});

test('screenshot and PDF hide the indicator through capture and restore it on success or failure', async (t) => {
  const modes = [];
  const fault = new Error('Capture failed.');
  const image = { mimeType: 'image/jpeg', data: 'fixture' };
  let fail = false;
  const capture = async (result) => {
    assert.equal(modes.at(-1), 'hidden');
    if (fail) throw fault;
    return result;
  };
  const env = await controllerFixture(
    t,
    {
      browser: { setAgentGlow: async (_id, mode) => modes.push(mode) },
      capture: { screenshot: () => capture(image) },
      files: { exportPdf: () => capture({ saved: true }) },
    },
    { reviewActions: false },
  );
  const { controller, root } = env;
  await grantToAgent(env);
  assert.deepEqual((await callAgent(controller, 'browser_screenshot')).image, image);
  assert.deepEqual(modes.splice(0), ['idle', 'active', 'hidden', 'active', 'idle']);
  assert.equal((await callAgent(controller, 'browser_pdf')).saved, true);
  assert.deepEqual(modes.splice(0), ['active', 'hidden', 'active', 'idle']);
  fail = true;
  await assert.rejects(callAgent(controller, 'browser_screenshot'), fault);
  assert.deepEqual(modes.splice(0), ['active', 'hidden', 'active', 'idle']);
  await assert.rejects(callAgent(controller, 'browser_pdf'), fault);
  assert.deepEqual(modes.splice(0), ['active', 'hidden', 'active', 'idle']);
  controller.stop();
  controller.frameChanged({ ...root, tabId });
  assert.deepEqual(modes, ['off']);
  assert.equal(controller.stateFor(owner, env.tab).paused, true);
});

test('a screenshot upload captures the page while the agent indicator is hidden', async (t) => {
  const modes = [];
  const env = await controllerFixture(
    t,
    {
      browser: { setAgentGlow: async (_id, mode) => modes.push(mode) },
      capture: {
        screenshot() {
          assert.equal(modes.at(-1), 'hidden');
          return { mimeType: 'image/jpeg', data: 'fixture' };
        },
      },
    },
    { reviewActions: false },
  );
  await grantToAgent(env);
  const { controller, browser } = env;
  const run = browser.runInPage;
  browser.runInPage = async (id, documentId, input) => {
    if (input.kind === 'inspect') return { role: 'button', label: 'Choose file', signature: 'same' };
    if (input.kind === 'act') {
      assert.equal(input.files[0].data, 'fixture');
      return { dispatched: true };
    }
    return run(id, documentId, input);
  };
  await callAgent(controller, 'browser_snapshot');
  const result = await callAgent(controller, 'browser_upload', { ref, screenshot: true });
  assert.equal(result.dispatched, true);
  assert.equal(modes.at(-1), 'idle');
});

test('overlapping captures keep the glow hidden until both finish', async (t) => {
  const changes = [];
  const env = await controllerFixture(t, { browser: { setAgentGlow: async (_id, mode) => changes.push(mode) } });
  await grantToAgent(env);
  const { capture } = await env.controller.visualScope(tabId, agent);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const a = capture(() => first.promise);
  const b = capture(() => second.promise);
  first.resolve();
  await a;
  assert.equal(changes.at(-1), 'hidden');
  second.resolve();
  await b;
  assert.equal(changes.at(-1), 'idle');
});
