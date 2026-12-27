import test from 'node:test';
import assert from 'node:assert/strict';

import { createSettingsControl } from '../../../src/core/settings.js';
import { BrowserToolError } from '../../../src/protocol/errors.js';
import { bridgeVersion } from '../../../src/protocol/tools.js';

function createFakeStorage(initial = {}) {
  const data = { ...initial };
  const sets = [];
  return {
    data,
    sets,
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
    },
    async set(entries) {
      sets.push(entries);
      Object.assign(data, entries);
    },
  };
}

function createServices(overrides = {}) {
  const local =
    overrides.local ??
    createFakeStorage({
      ainsepSidebarTab: 'chat',
      ainsepAppearance: 'dark',
      ainsepLanguage: 'browser',
      ainsepDesktopAlerts: false,
    });
  const calls = {
    activeTab: [],
    hasAccess: [],
    stateFor: [],
    setProfile: [],
    stopClient: [],
    permission: 0,
    controllerStop: 0,
    workflowsPause: 0,
    visualStopAll: 0,
    tasksStop: 0,
    agentChatStop: 0,
  };
  const state = overrides.state ?? {
    taskPaused: true,
    paused: false,
    handoffs: [{ id: 'h1' }, { id: 'h2' }],
    active: { id: 7, origin: 'https://example.com', owner: 'agent:alpha' },
    agents: [
      { id: 'agent:alpha', label: 'Alpha', acting: true, following: true, tabs: [{ tabId: 7 }, { tabId: 9 }] },
      { id: 'agent:beta', label: 'Beta', acting: false, tabs: [] },
    ],
  };
  const services = {
    label: 'Chrome',
    ui: { version: () => '1.2.3' },
    storage: { local },
    modelKeys: { list: async () => ({ entries: [] }) },
    native: {
      enabled: true,
      status: 'connected',
      profile: async () => 'work',
      setProfile: async (value, afterReply) => {
        calls.setProfile.push({ value, afterReply });
        return {
          previousProfile: 'work',
          profile: value,
          saved: true,
          reconnecting: value !== 'work',
          connectionWillClose: value !== 'work',
        };
      },
      stopClient: (owner, afterReply) => {
        calls.stopClient.push({ owner, afterReply });
        return true;
      },
    },
    browser: {
      activeTab: async (windowId) => {
        calls.activeTab.push(windowId);
        return { id: 7, url: 'https://example.com/page' };
      },
      hasAccess: async (url) => {
        calls.hasAccess.push(url);
        return true;
      },
    },
    notifications: {
      permission: async () => {
        calls.permission += 1;
        return 'granted';
      },
    },
    workflows: {
      state: async () => ({
        paused: true,
        items: [{ kind: 'check' }, { kind: 'shortcut' }, { kind: 'check' }],
        running: [{ id: 'r1' }],
        recording: { id: 'rec-1' },
      }),
      runningCounts: () => ({ workflows: 1, recordings: 2 }),
      pause: async () => {
        calls.workflowsPause += 1;
      },
    },
    visual: {
      active: () => true,
      status: () => ({ followNavigation: true, pointerOverlay: false }),
      stopAll: async () => {
        calls.visualStopAll += 1;
      },
    },
    controller: {
      stateFor: (owner, activeRaw) => {
        calls.stateFor.push({ owner, activeRaw });
        return state;
      },
      sharedTabs: () => 3,
      stop: () => {
        calls.controllerStop += 1;
      },
    },
    tasks: {
      runningCount: () => 1,
      keyId: () => undefined,
      stop: () => {
        calls.tasksStop += 1;
      },
    },
    agentChat: {
      stop: () => {
        calls.agentChatStop += 1;
      },
    },
    ...overrides.services,
  };
  return { services, local, calls };
}

test('get returns complete settings snapshot on Chrome-like ports', async () => {
  const { services, calls } = createServices();
  const control = createSettingsControl(services);
  const controller = new AbortController();

  const result = await control.call({
    input: { action: 'get', windowId: 12 },
    owner: 'agent:alpha',
    signal: controller.signal,
  });

  assert.deepEqual(calls.activeTab, [12]);
  assert.equal(calls.hasAccess.length, 1);
  assert.equal(calls.hasAccess[0].href, 'https://example.com/page');
  assert.deepEqual(calls.stateFor, [{ owner: 'agent:alpha', activeRaw: { id: 7, url: 'https://example.com/page' } }]);
  assert.deepEqual(result, {
    action: 'get',
    browser: 'Chrome',
    version: '1.2.3',
    bridgeVersion,
    companion: { enabled: true, status: 'connected', profile: 'work' },
    sidebar: { mainTab: 'chat', chatAvailable: false, models: [], language: 'browser', appearance: 'dark' },
    alerts: { enabled: false, permission: 'granted', enableAt: 'Settings > Desktop alerts > Enable alerts' },
    session: { agentId: 'alpha', taskPaused: true },
    activeTab: { tabId: 7, origin: 'https://example.com', shared: true, hasSiteAccess: true },
    agents: [
      { agentId: 'alpha', label: 'Alpha', acting: true, following: true, self: true, tabIds: [7, 9] },
      { agentId: 'beta', label: 'Beta', acting: false, following: false, self: false, tabIds: [] },
    ],
    workflows: { schedulesPaused: true, checks: 2, running: 1, recording: { id: 'rec-1' } },
    visualRecording: { available: true, active: true, followNavigation: true, pointerOverlay: false },
    handoffs: 2,
    paused: false,
  });
});

test('get handles Firefox-like ports without visual or notification permission and defaults missing tab/recording state', async () => {
  const local = {
    async get(keys) {
      if (keys === 'ainsepSidebarTab') return null;
      return {};
    },
    async set() {},
  };
  const { services, calls } = createServices({
    local,
    state: {
      taskPaused: false,
      paused: true,
      handoffs: [],
      active: { id: 8, origin: 'about:addons', owner: 'agent:other' },
      agents: [{ id: 'sidebar', label: 'Sidebar', acting: false, tabs: [] }],
    },
    services: {
      label: 'Firefox',
      notifications: undefined,
      visual: undefined,
      browser: {
        activeTab: async () => ({ id: 8, url: 'about:addons' }),
        hasAccess: async () => {
          calls.hasAccess.push('unexpected');
          return true;
        },
      },
      workflows: {
        state: async () => ({ paused: false, items: [{ kind: 'shortcut' }], running: [] }),
        pause: async () => {},
      },
    },
  });
  const control = createSettingsControl(services);

  const result = await control.call({ input: { action: 'get' }, owner: 'agent:alpha' });

  assert.deepEqual(calls.hasAccess, []);
  assert.equal(result.browser, 'Firefox');
  assert.deepEqual(result.sidebar, {
    mainTab: 'agents',
    chatAvailable: false,
    models: [],
    language: 'browser',
    appearance: 'system',
  });
  assert.deepEqual(result.alerts, {
    enabled: true,
    permission: 'unavailable',
    enableAt: 'Settings > Desktop alerts > Enable alerts',
  });
  assert.deepEqual(result.activeTab, {
    tabId: 8,
    origin: 'about:addons',
    shared: false,
    hasSiteAccess: false,
  });
  assert.deepEqual(result.agents, [
    { agentId: 'sidebar', label: 'Sidebar', acting: false, following: false, self: false, tabIds: [] },
  ]);
  assert.deepEqual(result.workflows, { schedulesPaused: false, checks: 0, running: 0, recording: null });
  assert.deepEqual(result.visualRecording, { available: false, active: false });
  assert.equal(result.paused, true);
});

test('get handles visual active/inactive variants, notification permission variants, null active tab, and non-string owner', async () => {
  const { services: inactiveVisual } = createServices({
    state: { taskPaused: false, paused: false, handoffs: [], active: null, agents: [] },
    services: {
      browser: { activeTab: async () => null, hasAccess: async () => false },
      notifications: {},
      visual: { active: () => false },
    },
  });
  const res1 = await createSettingsControl(inactiveVisual).call({ input: { action: 'get' }, owner: undefined });
  assert.equal(res1.session.agentId, undefined);
  assert.equal(res1.activeTab, null);
  assert.equal(res1.alerts.permission, 'unavailable');
  assert.deepEqual(res1.visualRecording, { available: true, active: false });

  const { services: noStatusVisual } = createServices({
    local: createFakeStorage({ ainsepSidebarTab: 'invalid-tab' }),
    services: {
      notifications: { permission: async () => 'denied' },
      visual: { active: () => true },
    },
  });
  const res2 = await createSettingsControl(noStatusVisual).call({ input: { action: 'get' }, owner: 'agent:alpha' });
  assert.equal(res2.sidebar.mainTab, 'agents');
  assert.equal(res2.alerts.permission, 'denied');
  assert.deepEqual(res2.visualRecording, { available: true, active: true });

  const { services: defaultPerm } = createServices({
    services: {
      notifications: { permission: async () => 'default' },
    },
  });
  const res3 = await createSettingsControl(defaultPerm).call({ input: { action: 'get' }, owner: 'agent:alpha' });
  assert.equal(res3.alerts.permission, 'unavailable');
});

test('get reports unavailable for every failing or non-conforming subsystem', async () => {
  const failingLocal = {
    async get() {
      throw new Error('storage down');
    },
    async set() {},
  };
  const { services } = createServices({
    local: failingLocal,
    services: {
      ui: {
        version() {
          throw new Error('manifest unavailable');
        },
      },
      native: {
        enabled: false,
        status: 'disconnected',
        profile: async () => {
          throw new Error('native down');
        },
      },
      browser: {
        activeTab: async () => {
          throw new Error('tabs down');
        },
        hasAccess: async () => false,
      },
      notifications: {
        permission: async () => {
          throw new Error('notifications down');
        },
      },
      workflows: {
        state: async () => {
          throw new Error('workflows down');
        },
      },
    },
  });

  const result = await createSettingsControl(services).call({ input: { action: 'get' }, owner: 'agent:alpha' });

  assert.equal(result.version, 'unavailable');
  assert.equal(result.companion.profile, 'unavailable');
  assert.deepEqual(result.sidebar, {
    mainTab: 'unavailable',
    chatAvailable: false,
    models: [],
    language: 'unavailable',
    appearance: 'unavailable',
  });
  assert.deepEqual(result.alerts, {
    enabled: 'unavailable',
    permission: 'unavailable',
    enableAt: 'Settings > Desktop alerts > Enable alerts',
  });
  assert.equal(result.activeTab, 'unavailable');
  assert.equal(result.workflows, 'unavailable');

  const { services: nullSubsystems } = createServices({
    services: {
      native: { enabled: true, status: 'connected', profile: async () => null },
      browser: {
        activeTab: async () => ({ id: 7, url: 'https://example.com' }),
        hasAccess: async () => {
          throw new Error('permissions down');
        },
      },
      workflows: { state: async () => null },
    },
  });
  const result2 = await createSettingsControl(nullSubsystems).call({ input: { action: 'get' }, owner: 'agent:alpha' });
  assert.equal(result2.companion.profile, 'unavailable');
  assert.equal(result2.workflows, 'unavailable');
  assert.deepEqual(result2.activeTab, {
    tabId: 7,
    origin: 'https://example.com',
    shared: true,
    hasSiteAccess: 'unavailable',
  });
});

test('set_profile forwards afterReply and formats next guidance for named, default, and unchanged profiles', async () => {
  const { services, calls } = createServices();
  const control = createSettingsControl(services);
  const afterReply = () => {};

  const named = await control.call({
    input: { action: 'set_profile', profile: 'personal' },
    owner: 'agent:alpha',
    afterReply,
  });
  assert.deepEqual(calls.setProfile[0], { value: 'personal', afterReply });
  assert.deepEqual(named, {
    action: 'set_profile',
    previousProfile: 'work',
    profile: 'personal',
    saved: true,
    reconnecting: true,
    connectionWillClose: true,
    next: 'Discover connected browsers, then select the personal profile.',
  });

  const defaultProfile = await control.call({
    input: { action: 'set_profile', profile: '' },
    owner: 'agent:alpha',
    afterReply,
  });
  assert.equal(defaultProfile.next, 'Discover connected browsers, then select the default profile.');

  const unchanged = await control.call({
    input: { action: 'set_profile', profile: 'work' },
    owner: 'agent:alpha',
    afterReply,
  });
  assert.equal(unchanged.reconnecting, false);
  assert.equal('next' in unchanged, false);
});

test('set_main_tab, set_language, and set_appearance persist values and enforce injected deadlines', async () => {
  const { services, local } = createServices();
  const control = createSettingsControl(services);

  const tabResult = await control.call({
    input: { action: 'set_main_tab', mainTab: 'agents' },
    owner: 'agent:alpha',
  });
  assert.deepEqual(tabResult, { action: 'set_main_tab', mainTab: 'agents', saved: true });
  assert.equal(local.data.ainsepSidebarTab, 'agents');

  const langResult = await control.call({
    input: { action: 'set_language', language: 'browser' },
    owner: 'agent:alpha',
  });
  assert.deepEqual(langResult, { action: 'set_language', language: 'browser', saved: true });
  assert.equal(local.data.ainsepLanguage, 'browser');

  const appearanceResult = await control.call({
    input: { action: 'set_appearance', appearance: 'light' },
    owner: 'agent:alpha',
  });
  assert.deepEqual(appearanceResult, { action: 'set_appearance', appearance: 'light', saved: true });
  assert.equal(local.data.ainsepAppearance, 'light');

  let cleared = 0;
  const timers = [];
  const hangingLocal = {
    get: () => new Promise(() => {}),
    set: () => new Promise(() => {}),
  };
  const { services: slowServices } = createServices({ local: hangingLocal });
  const timedControl = createSettingsControl(slowServices, {
    setTimeout(fn) {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout() {
      cleared += 1;
    },
  });

  const pending = timedControl.call({
    input: { action: 'set_main_tab', mainTab: 'chat' },
    owner: 'agent:alpha',
  });
  timers.shift()();
  await assert.rejects(
    pending,
    (error) => error instanceof BrowserToolError && error.message === 'Sidebar tab storage did not respond.',
  );
  assert.equal(cleared, 1);
});

test('set_alerts saves preference and adds denied permission hint only when enabled and denied', async () => {
  const { services, local, calls } = createServices();
  const control = createSettingsControl(services);

  const disabled = await control.call({
    input: { action: 'set_alerts', enabled: false },
    owner: 'agent:alpha',
  });
  assert.deepEqual(disabled, { action: 'set_alerts', enabled: false, saved: true });
  assert.equal(local.data.ainsepDesktopAlerts, false);
  assert.equal(calls.permission, 0);

  const granted = await control.call({
    input: { action: 'set_alerts', enabled: true },
    owner: 'agent:alpha',
  });
  assert.deepEqual(granted, { action: 'set_alerts', enabled: true, saved: true });
  assert.equal(local.data.ainsepDesktopAlerts, true);
  assert.equal(calls.permission, 1);

  const { services: defaultPermServices } = createServices({
    services: { notifications: { permission: async () => 'default' } },
  });
  const defaultPerm = await createSettingsControl(defaultPermServices).call({
    input: { action: 'set_alerts', enabled: true },
    owner: 'agent:alpha',
  });
  assert.deepEqual(defaultPerm, { action: 'set_alerts', enabled: true, saved: true });

  const { services: firefoxServices } = createServices({
    services: { notifications: undefined },
  });
  const noPerm = await createSettingsControl(firefoxServices).call({
    input: { action: 'set_alerts', enabled: true },
    owner: 'agent:alpha',
  });
  assert.deepEqual(noPerm, { action: 'set_alerts', enabled: true, saved: true });

  const { services: deniedServices } = createServices({
    services: { notifications: { permission: async () => 'denied' } },
  });
  const denied = await createSettingsControl(deniedServices).call({
    input: { action: 'set_alerts', enabled: true },
    owner: 'agent:alpha',
  });
  assert.deepEqual(denied, {
    action: 'set_alerts',
    enabled: true,
    saved: true,
    permission: 'denied',
    next: "Allow notifications for this extension in the browser's and the computer's notification settings.",
  });
});

test('stop_agent handles other agents, self-stop receipts, rejected stops, and unknown IDs', async () => {
  const { services, calls } = createServices();
  const control = createSettingsControl(services);
  const afterReply = () => {};

  const other = await control.call({
    input: { action: 'stop_agent', agentId: 'beta' },
    owner: 'agent:alpha',
    afterReply,
  });
  assert.deepEqual(other, {
    action: 'stop_agent',
    agentId: 'beta',
    accepted: true,
    releasedTabs: 0,
    selfStopped: false,
  });
  assert.deepEqual(calls.stopClient[0], { owner: 'agent:beta', afterReply: undefined });

  const self = await control.call({
    input: { action: 'stop_agent', agentId: 'alpha' },
    owner: 'agent:alpha',
    afterReply,
  });
  assert.deepEqual(self, {
    action: 'stop_agent',
    agentId: 'alpha',
    accepted: true,
    releasedTabs: 2,
    selfStopped: true,
  });
  assert.deepEqual(calls.stopClient[1], { owner: 'agent:alpha', afterReply });

  await assert.rejects(
    control.call({ input: { action: 'stop_agent', agentId: 'ghost' }, owner: 'agent:alpha' }),
    /Unknown agentId "ghost"\. Call browser_settings with action "get" for current IDs\./,
  );

  const { services: rejectedStop } = createServices({
    services: {
      native: { enabled: true, status: 'connected', stopClient: () => false },
    },
  });
  const rejected = await createSettingsControl(rejectedStop).call({
    input: { action: 'stop_agent', agentId: 'alpha' },
    owner: 'agent:alpha',
    afterReply,
  });
  assert.deepEqual(rejected, {
    action: 'stop_agent',
    agentId: 'alpha',
    accepted: false,
    releasedTabs: 2,
    selfStopped: false,
  });

  const { services: missingAgents } = createServices({
    state: { taskPaused: false, paused: false, handoffs: [], active: null },
  });
  await assert.rejects(
    createSettingsControl(missingAgents).call({
      input: { action: 'stop_agent', agentId: 'alpha' },
      owner: 'agent:alpha',
    }),
    /Unknown agentId "alpha"/,
  );
});

test('Follow defaults to the calling agent and can name a peer', async (t) => {
  const setFollow = t.mock.fn((_owner, enabled) => ({ enabled }));
  const { services } = createServices();
  services.controller.setFollow = setFollow;
  const control = createSettingsControl(services);
  const owner = 'agent:alpha';
  assert.deepEqual(await control.call({ owner, input: { action: 'follow', enabled: true } }), {
    action: 'follow',
    agentId: 'alpha',
    enabled: true,
  });
  assert.deepEqual(await control.call({ owner, input: { action: 'follow', agentId: 'beta', enabled: false } }), {
    action: 'follow',
    agentId: 'beta',
    enabled: false,
  });
  assert.deepEqual(
    setFollow.mock.calls.map(({ arguments: args }) => args),
    [
      [owner, true],
      ['agent:beta', false],
    ],
  );
});

test('Naming a group applies to the calling session', async (t) => {
  const receipt = { groupName: 'AINSEP · Research · 1', groupingAvailable: true, updatedGroups: 1 };
  const setGroupName = t.mock.fn(async () => receipt);
  const { services } = createServices();
  services.controller.setGroupName = setGroupName;
  const input = { action: 'set_group_name', name: 'Research' };
  assert.deepEqual(await createSettingsControl(services).call({ owner: 'agent:alpha', input }), receipt);
  assert.deepEqual(setGroupName.mock.calls[0].arguments, ['agent:alpha', 'Research']);
});

test('stop_all reports selfStopped, stops caller last with afterReply, and handles missing agents', async () => {
  const { services, calls } = createServices();
  const control = createSettingsControl(services);
  const afterReply = () => {};

  const result = await control.call({
    input: { action: 'stop_all' },
    owner: 'agent:alpha',
    afterReply,
  });
  assert.deepEqual(result, {
    action: 'stop_all',
    accepted: true,
    agents: 2,
    releasedTabs: 3,
    recordings: 3,
    schedulesPaused: true,
    selfStopped: true,
  });
  assert.deepEqual(calls.stopClient, [
    { owner: 'agent:beta', afterReply: undefined },
    { owner: 'agent:alpha', afterReply },
  ]);

  const { services: outsiderServices } = createServices();
  const outsider = await createSettingsControl(outsiderServices).call({
    input: { action: 'stop_all' },
    owner: 'agent:gamma',
    afterReply,
  });
  assert.equal(outsider.selfStopped, false);
  assert.equal(outsider.agents, 2);

  const { services: emptyAgentsServices } = createServices({
    state: { taskPaused: false, paused: false, handoffs: [], active: null },
  });
  const empty = await createSettingsControl(emptyAgentsServices).call({
    input: { action: 'stop_all' },
    owner: 'agent:alpha',
  });
  assert.equal(empty.selfStopped, false);
  assert.equal(empty.agents, 0);
});

test('call rejects aborted signals and unknown actions', async () => {
  const { services } = createServices();
  const control = createSettingsControl(services);

  const reason = new Error('aborted by caller');
  await assert.rejects(
    control.call({
      input: { action: 'get' },
      owner: 'agent:alpha',
      signal: AbortSignal.abort(reason),
    }),
    (error) => error === reason,
  );

  await assert.rejects(
    control.call({ input: { action: 'bogus' }, owner: 'agent:alpha' }),
    (error) => error instanceof BrowserToolError && error.message === 'Unknown action "bogus".',
  );

  await assert.rejects(
    control.call({ input: { action: 'toString' }, owner: 'agent:alpha' }),
    (error) => error instanceof BrowserToolError && error.message === 'Unknown action "toString".',
  );
});

test('get names a profile change that failed', async () => {
  const { services } = createServices();
  services.native.profileFailure = 'typo';
  const result = await createSettingsControl(services).call({
    input: { action: 'get', windowId: 12 },
    owner: 'agent:alpha',
    signal: new AbortController().signal,
  });
  assert.equal(result.companion.failedProfile, 'typo');
});

test('get reports Chat as available only while a saved key can be used', async () => {
  const cases = [
    [async () => ({ entries: [{ ready: false }] }), false],
    [async () => ({ entries: [{ ready: false }, { ready: true }] }), true],
    [
      async () => {
        throw new Error('Storage unavailable');
      },
      'unavailable',
    ],
  ];
  for (const [list, expected] of cases) {
    const { services } = createServices({ services: { modelKeys: { list } } });
    const result = await createSettingsControl(services).call({ input: { action: 'get' }, owner: 'agent:alpha' });
    assert.equal(result.sidebar.chatAvailable, expected);
  }
});

test('set_model changes the named key, or the one the caller’s task uses, and get reports the choices', async () => {
  const entries = [
    { id: 'key-1', provider: 'openai', endpoint: 'https://fixture.test', model: 'one', ready: true },
    { id: 'key-2', provider: 'anthropic', model: 'two', effort: 'max', ready: false },
  ];
  const tuned = [];
  const modelKeys = {
    list: async () => ({ entries, defaultId: 'key-1' }),
    tune: async (input) => {
      tuned.push(input);
      return { keyId: input.keyId ?? 'key-1', provider: 'anthropic', model: 'two', effort: 'xhigh' };
    },
  };
  const tasks = { keyId: (owner) => (owner === 'panel:chat' ? 'key-2' : undefined) };
  const { services } = createServices({ services: { modelKeys, tasks } });
  const control = createSettingsControl(services);
  const call = (input, owner = 'panel:chat') => control.call({ input, owner });

  assert.deepEqual(await call({ action: 'set_model', effort: 'xhigh' }), {
    action: 'set_model',
    keyId: 'key-2',
    provider: 'anthropic',
    model: 'two',
    effort: 'xhigh',
    next: 'It applies from the next sidebar message.',
  });
  await call({ action: 'set_model', model: 'three' }, 'agent:alpha');
  await call({ action: 'set_model', keyId: 'key-1', model: 'four' });
  assert.deepEqual(tuned, [
    { keyId: 'key-2', model: undefined, effort: 'xhigh' },
    { keyId: undefined, model: 'three', effort: undefined },
    { keyId: 'key-1', model: 'four', effort: undefined },
  ]);

  const chat = await call({ action: 'get' });
  assert.deepEqual(chat.sidebar.models, [
    { keyId: 'key-1', provider: 'openai', model: 'one', effort: 'default', current: false },
    { keyId: 'key-2', provider: 'anthropic', model: 'two', effort: 'max', current: true },
  ]);
  const agent = await call({ action: 'get' }, 'agent:alpha');
  assert.deepEqual(
    agent.sidebar.models.map(({ current }) => current),
    [true, false],
  );
});
