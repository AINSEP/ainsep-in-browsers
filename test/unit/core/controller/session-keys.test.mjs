import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';

const agent = 'agent:one';
const missing = {
  message: /^This browser has no session to continue with that key\./,
  failure: { code: 'NO_ACCESS', retryable: false },
};

async function sessionsFixture(t, ports) {
  const env = await controllerFixture(t, ports);
  const { browser, controller } = env;
  const open = new Map(
    [20, 21, 22].map((id) => [id, { id, title: `Tab ${id}`, url: `https://site${id}.test/`, windowId: 1 }]),
  );
  browser.tab = async (id) => {
    if (id === tabId) return env.tab;
    if (!open.has(id)) throw new Error(`No tab with id: ${id}.`);
    return open.get(id);
  };
  const connect = (session, label = 'Agent') => {
    controller.connect(session, label);
    return (name, args = {}) => controller.call(session, name, { args });
  };
  const listed = async (call) => (await call('browser_list_tabs')).tabs.map((tab) => tab.tabId);
  return { ...env, open, connect, listed };
}

const taken = (id) => ({ tabId: id, title: `Tab ${id}`, url: `https://site${id}.test/`, shared: true });

test('the same session key restores shares after the browser background restarts', async (t) => {
  const saved = {};
  const sessionStorage = {
    get: async (key) => ({ [key]: saved[key] }),
    set: async (items) => Object.assign(saved, structuredClone(items)),
  };
  const before = await sessionsFixture(t, { sessionStorage });
  const first = before.connect(agent);
  const { sessionKey } = await first('browser_request_tab', { tabId: 20 });
  await first('browser_request_tab', { tabId: 21 });
  await first('browser_release_tab', { tabId: 21 });

  const after = await sessionsFixture(t, { sessionStorage });
  const next = after.connect('agent:after');
  assert.deepEqual(await next('browser_request_tab', { sessionKey }), {
    tabs: [taken(20)],
    untrustedPageContent: true,
    sessionKey,
  });
  const peer = after.connect('agent:peer');
  await assert.rejects(peer('browser_request_tab', { sessionKey }), /still connected/);
  after.controller.disconnect('agent:after', { stopped: true });
  await peer('browser_list_tabs');
  const third = await sessionsFixture(t, { sessionStorage });
  await assert.rejects(third.connect('agent:third')('browser_request_tab', { sessionKey }), missing);
});

test('checkpointing retries rejected storage writes and Stop wins over a pending restore', async (t) => {
  const saved = {};
  const reading = Promise.withResolvers();
  const sessionStorage = {
    get: t.mock.fn(() => reading.promise),
    set: t.mock.fn(async (items) => Object.assign(saved, items)),
  };
  sessionStorage.set.mock.mockImplementationOnce(async () => {
    throw new Error('storage down');
  });
  const { controller, connect } = await sessionsFixture(t, { sessionStorage });
  const next = connect(agent);
  controller.stop();
  reading.resolve({
    'ainsep.agentSessions': [['00000000-0000-4000-8000-000000000001', { label: 'Fixture', tabIds: [20] }]],
  });
  await next('browser_list_tabs');
  assert.deepEqual(Object.values(saved), [[]]);
  assert.equal(sessionStorage.set.mock.callCount(), 2);

  sessionStorage.get.mock.mockImplementationOnce(async () => {
    throw new Error('storage unavailable');
  });
  const after = await sessionsFixture(t, { sessionStorage });
  const { sessionKey } = await after.connect(agent)('browser_request_tab', { tabId: 20 });
  assert.ok(sessionKey);
});

test('a restarted client takes back its tabs and name with the key', async (t) => {
  const { controller, connect, listed, panel } = await sessionsFixture(t);
  const first = connect(agent, 'MCP session 1');
  const { sessionKey } = await first('browser_request_tab', { tabId: 20 });
  assert.equal((await first('browser_request_tab', { tabId: 21 })).sessionKey, sessionKey, 'one key per session');
  await first('browser_request_tab', { tabId: 22 });
  await first('browser_release_tab', { tabId: 22 });
  controller.disconnect(agent);

  const second = connect('agent:two', 'MCP session 2');
  await second('browser_request_tab');
  assert.deepEqual(await second('browser_request_tab', { sessionKey }), {
    tabs: [taken(20), taken(21)],
    untrustedPageContent: true,
    sessionKey,
  });
  assert.deepEqual(panel().requests, [], 'the earlier request for a tab is settled');
  assert.deepEqual(await listed(second), [20, 21], 'a tab that was released earlier stays released');
  controller.disconnect('agent:two');

  const third = connect('agent:three', 'MCP session 3');
  assert.equal(
    (await third('browser_request_tab', { sessionKey })).tabs.length,
    2,
    'the key works after every restart',
  );
  const other = connect('agent:other');
  assert.equal((await other('browser_request_tab', { tabId: 20 })).shared, true, 'another agent can take the tab');
});

test('a client without the key gets nothing from an ended session', async (t) => {
  const { controller, connect, listed } = await sessionsFixture(t);
  const { sessionKey } = await connect(agent)('browser_request_tab', { tabId: 20 });
  const sameName = connect('agent:two');
  await assert.rejects(sameName('browser_request_tab', { sessionKey }), {
    message: /^That session is still connected and has its tabs\./,
    failure: missing.failure,
  });
  controller.disconnect(agent);
  assert.deepEqual(await sameName('browser_list_tabs'), { tabs: [], paused: false }, 'no key is given without a tab');
  await assert.rejects(sameName('browser_request_tab', { sessionKey: sessionKey.replace(/^0/, 'f') }), missing);
  await sameName('browser_request_tab', { sessionKey });
  assert.deepEqual(await listed(sameName), [20]);
});

test('tabs that are gone or in use do not hold up the others', async (t) => {
  const { controller, connect, listed, open } = await sessionsFixture(t);
  const first = connect(agent);
  const { sessionKey } = await first('browser_request_tab', { tabId: 20 });
  await first('browser_request_tab', { tabId: 21 });
  await first('browser_request_tab', { tabId: 22 });
  controller.disconnect(agent);
  open.delete(20);
  const peer = connect('agent:peer', 'Peer');
  await peer('browser_request_tab', { tabId: 21 });
  await controller.takeOver(21);

  const second = connect('agent:two');
  const { tabs } = await second('browser_request_tab', { sessionKey });
  assert.deepEqual(tabs, [
    {
      tabId: 20,
      shared: false,
      error: 'That tab is closed. List the open tabs again.',
      errorDetails: { code: 'TAB_CLOSED', retryable: false },
    },
    {
      tabId: 21,
      shared: false,
      error: 'The user took over that tab from Peer. Wait until they click Continue, or choose another tab.',
      errorDetails: { code: 'NO_ACCESS', retryable: false },
    },
    taken(22),
  ]);
  assert.deepEqual(await listed(peer), [21], 'the other agent keeps its tab');
});

test('a session that the user stopped cannot be continued', async (t) => {
  const { controller, connect } = await sessionsFixture(t);
  const stopped = await connect(agent)('browser_request_tab', { tabId: 20 });
  controller.disconnect(agent, { stopped: true });
  const ended = await connect('agent:two')('browser_request_tab', { tabId: 21 });
  controller.disconnect('agent:two');
  controller.stop();
  const next = connect('agent:three');
  for (const { sessionKey } of [stopped, ended]) {
    await assert.rejects(next('browser_request_tab', { sessionKey }), missing);
  }
});

test('Stop during a return leaves the tabs released', async (t) => {
  const { controller, connect, listed, browser } = await sessionsFixture(t);
  const { sessionKey } = await connect(agent)('browser_request_tab', { tabId: 20 });
  controller.disconnect(agent);
  const second = connect('agent:two');
  const { tab } = browser;
  browser.tab = async (id) => {
    controller.stop();
    return tab(id);
  };
  const { tabs } = await second('browser_request_tab', { sessionKey });
  assert.equal(tabs[0].shared, false);
  assert.match(tabs[0].error, /or the user stopped it/);
  assert.deepEqual(await listed(second), []);
});

test('a user take-over during session takeback leaves the tab in handoff', async (t) => {
  const { browser, controller, connect, listed } = await sessionsFixture(t);
  const { sessionKey } = await connect(agent)('browser_request_tab', { tabId: 20 });
  controller.disconnect(agent);
  const peer = connect('agent:peer', 'Peer');
  await peer('browser_request_tab', { tabId: 20 });
  const next = connect('agent:next');
  const entered = Promise.withResolvers();
  const permission = Promise.withResolvers();
  const access = browser.hasAccess;
  browser.hasAccess = () => {
    browser.hasAccess = access;
    entered.resolve();
    return permission.promise;
  };
  const restoring = next('browser_request_tab', { sessionKey });
  await entered.promise;
  await controller.takeOver(20);
  permission.resolve(true);

  const { tabs } = await restoring;
  assert.equal(tabs[0].shared, false);
  assert.match(tabs[0].error, /The user took over that tab from Peer/);
  assert.deepEqual(await listed(peer), [20]);
  assert.equal((await peer('browser_handoff', { tabId: 20, action: 'status' })).status, 'waiting_for_user');
});

test('only the most recent ended sessions are remembered', async (t) => {
  const { controller, connect } = await sessionsFixture(t);
  const keys = [];
  for (let index = 0; index < 1001; index++) {
    const session = `agent:${index}`;
    keys.push((await connect(session)('browser_request_tab', { tabId: 20 })).sessionKey);
    controller.disconnect(session);
  }
  const next = connect('agent:next');
  await assert.rejects(next('browser_request_tab', { sessionKey: keys[0] }), missing);
  assert.equal((await next('browser_request_tab', { sessionKey: keys[1] })).tabs.length, 1);
});

test('a sidebar session is given no key', async (t) => {
  const { controller } = await sessionsFixture(t);
  assert.deepEqual(await controller.call(owner, 'browser_list_tabs', { args: {} }), {
    tabs: [{ tabId, url: origin + '/start' }],
    paused: false,
  });
});
