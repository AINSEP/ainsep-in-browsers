import assert from 'node:assert/strict';
import test from 'node:test';
import { followAgentTab, setFollow, withPageOverlaysHidden } from '../../../../src/core/controller/agent-glow.js';
import { controllerFixture, origin, owner, ref, tabId } from './fixture.mjs';

const agent = 'agent:fixture';

test('Follow switches only when the followed agent changes tabs and tolerates a closed tab', async () => {
  const other = 'agent:peer';
  const selected = [];
  const context = {
    browser: {
      async activateTab(id) {
        selected.push(id);
        throw new Error('Tab closed');
      },
    },
    onChange() {},
    follow: { owner: undefined, tabs: new Map() },
    clients: new Map([
      [agent, 'Agent'],
      [other, 'Agent'],
      ['panel:local', 'Panel'],
    ]),
    tabs: new Map([
      [7, { owner: agent }],
      [8, { owner: agent }],
      [9, { owner: other }],
    ]),
  };
  assert.throws(() => setFollow(context, 'panel:local', true), /no longer connected/);
  assert.throws(() => setFollow(context, 'agent:gone', true), /no longer connected/);
  followAgentTab(context, agent, 7);
  assert.deepEqual(selected, []);
  assert.deepEqual(setFollow(context, agent, true), { enabled: true });
  setFollow(context, agent, true);
  followAgentTab(context, agent, 7);
  followAgentTab(context, other, 9);
  followAgentTab(context, agent, 8);
  setFollow(context, other, true);
  setFollow(context, agent, false);
  assert.equal(context.follow.owner, other);
  followAgentTab(context, agent, 7);
  setFollow(context, other, false);
  followAgentTab(context, other, 10);
  setFollow(context, other, true);
  assert.deepEqual(selected, [7, 8, 9]);
});

test('ending a session or stopping removes Follow and its last tab', async (t) => {
  const activateTab = t.mock.fn(async () => ({}));
  const env = await controllerFixture(t, { browser: { activateTab } });
  const { controller } = env;
  await grantToAgent(env);
  controller.setFollow(agent, true);
  await callAgent(controller, 'browser_snapshot');
  assert.equal(activateTab.mock.callCount(), 1);
  controller.disconnect(agent);
  await grantToAgent(env);
  assert.equal(controller.stateFor(agent).agents[0].following, false);
  controller.setFollow(agent, true);
  assert.equal(activateTab.mock.callCount(), 1);
  controller.stop();
  assert.equal(controller.stateFor(agent).agents[0].following, false);
});

test('Follow moves to the tab that replaces the followed one', async (t) => {
  const activateTab = t.mock.fn(async () => {});
  const env = await controllerFixture(t, { browser: { activateTab } });
  const { controller } = env;
  await grantToAgent(env);
  controller.setFollow(agent, true);
  await callAgent(controller, 'browser_snapshot');
  controller.tabClosed(tabId, tabId + 1);
  controller.setFollow(agent, false);
  controller.setFollow(agent, true);
  assert.deepEqual(activateTab.mock.calls.at(-1).arguments, [tabId + 1]);
});

test('page messages use refs only for the intended session and exact current document', async (t) => {
  const env = await controllerFixture(t);
  const { controller, root } = env;
  await grantToAgent(env);
  await callAgent(controller, 'browser_snapshot');
  const input = { tabId, documentId: root.documentId, refs: ['unknown', ref] };
  assert.equal(controller.shareReference(agent, input), ref);
  assert.equal(controller.shareReference('agent:other', input), undefined);
  assert.equal(controller.shareReference(agent, { ...input, documentId: 'former' }), undefined);
  controller.release(tabId);
  assert.equal(controller.shareReference(agent, input), undefined);
});

test('equal labels get independent session names and a recovered session retains its custom name', async (t) => {
  const groupTab = t.mock.fn(async () => true);
  const renameAgentGroups = t.mock.fn(async () => ({ groupingAvailable: true, updatedGroups: 0 }));
  const env = await controllerFixture(t, { browser: { groupTab, renameAgentGroups } });
  const { controller } = env;
  const peer = 'agent:peer';
  const replacement = 'agent:recovered';
  await grantToAgent(env);
  controller.connect(peer, 'MCP session 1');
  await assert.rejects(controller.setGroupName(owner, 'Sidebar'), /Only connected agents/);
  assert.equal((await controller.setGroupName(peer, '')).groupName, 'AINSEP · MCP session 1 · 2');
  assert.deepEqual(await controller.setGroupName(agent, 'Research'), {
    groupName: 'AINSEP · Research · 1',
    groupingAvailable: true,
    updatedGroups: 0,
  });
  await callAgent(controller, 'browser_snapshot');
  const { sessionKey } = await controller.call(agent, 'browser_list_tabs');
  controller.disconnect(agent);
  controller.connect(replacement, 'MCP session 1');
  await controller.call(replacement, 'browser_request_tab', { args: { sessionKey } });
  await controller.call(replacement, 'browser_snapshot', { args: { tabId } });
  const titles = groupTab.mock.calls.map(({ arguments: [, id, title] }) => [id, title]);
  assert.deepEqual(titles, [
    [agent, 'AINSEP · Research · 1'],
    [replacement, 'AINSEP · Research · 1'],
  ]);
});

async function grantToAgent({ controller, share }) {
  controller.connect(agent, 'MCP session 1');
  await controller.call(agent, 'browser_request_tab');
  await share({ owner: agent, transfer: true });
}

function callAgent(controller, name, args = {}) {
  return controller.call(agent, name, { args: { tabId, ...args } });
}

function linger(timers) {
  const [timer] = [...timers.keys()].filter(({ delay }) => delay === 3000);
  assert.ok(timer, 'one short inactivity timer is scheduled');
  return {
    timer,
    expire() {
      const callback = timers.get(timer);
      timers.delete(timer);
      callback();
    },
  };
}

test('manual shares stay quiet, then activity lingers without flicker and releases immediately', async (t) => {
  const setAgentGlow = t.mock.fn(async () => {});
  const groupTab = t.mock.fn(async () => true);
  const ungroupTab = t.mock.fn(async () => {});
  // Like the browser timer methods, these reject being called with a controller receiver.
  const clock = new Map();
  const timers = {
    setTimeout(callback, delay) {
      assert.equal(this, undefined);
      const timer = { delay };
      clock.set(timer, callback);
      return timer;
    },
    clearTimeout(timer) {
      assert.equal(this, undefined);
      clock.delete(timer);
    },
  };
  const env = await controllerFixture(t, { browser: { setAgentGlow, groupTab, ungroupTab } }, timers);
  const { controller, root, tab } = env;
  const modes = () => setAgentGlow.mock.calls.map(({ arguments: [, mode] }) => mode);
  await grantToAgent(env);
  controller.frameChanged({ ...root, tabId, frameId: 3 });
  controller.frameChanged({ ...root, tabId, documentId: 'idle-root' });
  await assert.rejects(env.call('browser_snapshot'), /not shared/);
  assert.deepEqual(modes(), []);
  assert.equal(groupTab.mock.callCount(), 0);

  await callAgent(controller, 'browser_snapshot');
  const first = linger(clock);
  assert.deepEqual(modes(), ['active']);
  assert.deepEqual(groupTab.mock.calls[0].arguments, [tab, agent, 'AINSEP · MCP session 1 · 1']);
  await callAgent(controller, 'browser_snapshot');
  assert.equal(clock.has(first.timer), false);
  assert.deepEqual(modes(), ['active'], 'back-to-back calls preserve the same indicator');
  linger(clock).expire();
  assert.deepEqual(modes(), ['active', 'idle']);
  assert.equal(ungroupTab.mock.callCount(), 1);
  assert.equal((await controller.call(agent, 'browser_list_tabs')).tabs[0].tabId, tabId);

  await callAgent(controller, 'browser_snapshot');
  const next = linger(clock);
  assert.equal(groupTab.mock.callCount(), 2);
  await callAgent(controller, 'browser_release_tab');
  assert.equal(clock.has(next.timer), false);
  assert.equal(ungroupTab.mock.callCount(), 2);
  controller.frameChanged({ ...root, tabId, documentId: 'later-root' });
  assert.deepEqual(modes(), ['active', 'idle', 'active', 'off']);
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
  const { sessionKey, ...opened } = await controller.call(agent, 'browser_open', { args: { url: background.url } });
  assert.ok(sessionKey);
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
  assert.deepEqual(modes.splice(0), ['active', 'hidden', 'active']);
  assert.equal((await callAgent(controller, 'browser_pdf')).saved, true);
  assert.deepEqual(modes.splice(0), ['hidden', 'active']);
  fail = true;
  await assert.rejects(callAgent(controller, 'browser_screenshot'), fault);
  assert.deepEqual(modes.splice(0), ['hidden', 'active']);
  await assert.rejects(callAgent(controller, 'browser_pdf'), fault);
  assert.deepEqual(modes.splice(0), ['hidden', 'active']);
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
  assert.equal(modes.at(-1), 'active');
});

test('overlapping captures keep the glow hidden until both finish', async (t) => {
  const changes = [];
  const env = await controllerFixture(t, { browser: { setAgentGlow: async (_id, mode) => changes.push(mode) } });
  await grantToAgent(env);
  await callAgent(env.controller, 'browser_snapshot');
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
  assert.equal(changes.at(-1), 'active');
});

test('a dialog or attachment read does not retire another in-flight call on the same tab', async (t) => {
  const modes = [];
  const env = await controllerFixture(t, { browser: { setAgentGlow: async (_id, mode) => modes.push(mode) } });
  await grantToAgent(env);
  const { browser, controller, timers, panel } = env;
  const entered = Promise.withResolvers();
  const wait = Promise.withResolvers();
  browser.runInPage = async () => {
    entered.resolve();
    return wait.promise;
  };
  const pending = callAgent(controller, 'browser_snapshot');
  await entered.promise;
  assert.equal(panel().agents[0].acting, true);
  assert.deepEqual(await callAgent(controller, 'browser_list_attachments'), { files: [] });
  assert.equal(panel().agents[0].acting, true);
  assert.equal(timers.size, 0);
  wait.resolve({ text: 'Ready', elements: [] });
  await pending;
  assert.equal(panel().agents[0].acting, false);
  linger(timers).expire();
  assert.deepEqual(modes, ['active', 'idle']);
});

test('Stop clears the live feed while the agent stays connected', async (t) => {
  const env = await controllerFixture(t);
  await grantToAgent(env);
  await callAgent(env.controller, 'browser_snapshot');
  const steps = () => env.controller.stateFor(owner, env.tab).agents[0].steps;
  assert.deepEqual(steps(), [{ key: 'stepInspect' }]);
  env.controller.stop();
  assert.deepEqual(steps(), []);
});

test('an operation without a current tab share has no overlays to suspend', async () => {
  const capture = test.mock.fn(async () => 'masked picture');
  assert.equal(await withPageOverlaysHidden({ tabs: new Map() }, tabId, capture), 'masked picture');
  assert.equal(capture.mock.callCount(), 1);
});
