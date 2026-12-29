import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { startBackground } from '../../../src/core/background.js';
import { capabilityProfile } from '../../../src/protocol/capabilities.js';
import { bridgeVersion } from '../../../src/protocol/tools.js';
import { fakeIndexedDB } from '../../fixtures/indexed-db.mjs';
import { globals } from '../../fixtures/panel-dom.mjs';

function eventSource() {
  const listeners = [];
  return {
    addListener: (handler) => listeners.push(handler),
    removeListener: (handler) => listeners.splice(listeners.indexOf(handler), 1),
    emit: async (...args) => Promise.all(listeners.map((handler) => handler(...args))),
  };
}

function panel(url, documentId) {
  const onMessage = eventSource();
  const inbox = [];
  let sequence = 0;
  return {
    name: 'ainsep-panel',
    sender: { url, documentId },
    onMessage,
    onDisconnect: eventSource(),
    messages: inbox,
    postMessage: (message) => inbox.push(message),
    async request(type, details) {
      const id = ++sequence;
      await onMessage.emit({ id, type, ...details });
      const reply = inbox.find((entry) => entry.id === id);
      assert.ok(reply, 'The background replies to requests while a panel is connected.');
      return reply;
    },
  };
}

test('the extension worker binds only its own sidebar and releases session grants on disconnect or Stop', async (t) => {
  const tab = { id: 7, windowId: 4, title: 'Fixture', url: 'https://fixture.test/' };
  const origin = new URL(tab.url).origin;
  const panelUrl = 'chrome-extension://extension-fixture/platform/panel.html';
  const root = { frameId: 0, documentId: 'fixture-document', documentLifecycle: 'active', url: tab.url };
  const child = { ...root, frameId: 2, parentFrameId: 0, documentId: 'child', url: 'https://peer.test/' };
  const settings = { 'ainsep-companion-enabled': false };
  const native = panel(panelUrl);
  const api = {
    action: {},
    alarms: { onAlarm: eventSource(), clear: async () => {}, get: async () => undefined },
    debugger: { onEvent: eventSource(), onDetach: eventSource() },
    permissions: { contains: async () => true, onAdded: eventSource(), onRemoved: eventSource() },
    runtime: {
      id: 'extension-fixture',
      connectNative: () => native,
      getManifest: () => ({ manifest_version: 3 }),
      getURL: (file) => 'chrome-extension://extension-fixture/' + file,
      onStartup: eventSource(), onInstalled: eventSource(),
      onMessage: eventSource(),
      onConnect: eventSource(),
    },
    sidePanel: { setPanelBehavior: t.mock.fn(async () => {}) },
    storage: {
      session: { get: async () => ({}), set: async () => {} },
      local: {
        get: async (key) => ({ [key]: settings[key] }),
        set: async (update) => Object.assign(settings, update),
        remove: async (key) => { delete settings[key]; },
      },
    },
    tabs: {
      query: async ({ windowId }) => windowId === 4 ? [tab] : [],
      get: async (id) => { assert.equal(id, tab.id); return tab; },
      onRemoved: eventSource(), onReplaced: eventSource(), onUpdated: eventSource(), onActivated: eventSource(),
    },
    webRequest: {
      onBeforeRequest: eventSource(), onHeadersReceived: eventSource(), onBeforeRedirect: eventSource(),
      onCompleted: eventSource(), onErrorOccurred: eventSource(),
    },
    webNavigation: {
      onCompleted: eventSource(), onCommitted: eventSource(),
      onCreatedNavigationTarget: eventSource(), onDOMContentLoaded: eventSource(), onErrorOccurred: eventSource(),
      getAllFrames: async () => [root, child],
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: api });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else delete globalThis.chrome;
  });
  globals(t, { indexedDB: fakeIndexedDB() });
  await import('../../../src/chrome/background.js');
  await api.runtime.onStartup.emit();
  assert.deepEqual(api.sidePanel.setPanelBehavior.mock.calls[0].arguments, [{ openPanelOnActionClick: true }]);

  for (const url of ['https://fixture.test/panel.html', api.runtime.getURL('panel.html'),
    api.runtime.getURL('other/platform/panel.html'), api.runtime.getURL('chrome/panel.html'), api.runtime.getURL('firefox/panel.html'), panelUrl + '?other']) {
    const sender = panel(url);
    await api.runtime.onConnect.emit(sender);
    await sender.onMessage.emit({ id: 1, type: 'state', windowId: 4 });
    assert.deepEqual(sender.messages, []);
  }

  const first = panel(panelUrl, 'sidebar-document');
  const second = panel(panelUrl, 'different-sidebar-document');
  await api.runtime.onConnect.emit(first);
  await api.runtime.onConnect.emit(second);
  assert.equal((await first.request('state', { windowId: 9 })).result.active, null);
  const initial = (await first.request('state', { windowId: 4 })).result;
  assert.equal(initial.active.owner, undefined);
  assert.equal(initial.hasSiteAccess, true);
  assert.equal(initial.nativeStatus, 'Disconnected');
  assert.equal(initial.workflows.paused, false);

  assert.equal((await first.request('share', { tabId: tab.id, origin })).error, undefined);
  assert.equal((await second.request('share', { tabId: tab.id, origin })).error, 'This tab already has an owner. Use Transfer to move it.');
  const list = (client) => client.request('call', { name: 'browser_list_tabs', args: {} });
  assert.deepEqual((await list(first)).result.tabs.map(({ tabId }) => tabId), [tab.id]);
  assert.deepEqual((await list(second)).result.tabs, []);
  assert.equal((await first.request('release', { tabId: tab.id, windowId: 9 })).error, 'activeTabChanged');
  assert.equal((await first.request('unknown')).error, 'unknownPanelRequest');

  first.messages.length = 0;
  await api.tabs.onUpdated.emit(tab.id, { title: 'Updated fixture' });
  assert.ok(first.messages.some(({ event }) => event === 'changed'));

  await first.onDisconnect.emit();
  assert.equal((await second.request('state', { windowId: 4 })).result.active.owner, undefined);
  assert.equal((await second.request('share', { tabId: tab.id, origin })).error, undefined);
  assert.equal((await second.request('stop')).error, undefined);
  const stopped = (await second.request('state', { windowId: 4 })).result;
  assert.equal(stopped.active.owner, undefined);
  assert.equal(stopped.paused, true);
  assert.equal(stopped.workflows.paused, true);
  await verifyAgentChat(second, native, tab);
});

async function verifyAgentChat(sidebar, native, tab) {
  await sidebar.request('connect');
  await setImmediate();
  await native.onMessage.emit({ type: 'hello', version: bridgeVersion });
  await native.onMessage.emit({ type: 'session-start', owner: 'fixture', label: 'Test browser agent' });
  const chat = await sidebar.request('agent-chat', { windowId: tab.windowId, prompt: 'Hi' });
  const send = (id, name, args) => native.onMessage.emit({ type: 'call', owner: 'fixture', id, name, args });
  await send('inbox', 'browser_chat_inbox', { waitMs: 0 });
  await setImmediate();
  assert.deepEqual(native.messages.find(({ id }) => id === 'inbox').result, {
    messages: [{ id: chat.result.id, text: 'Hi', tabId: tab.id, url: tab.url }],
  });
  await send('request', 'browser_request_tab', {});
  await setImmediate();
  await sidebar.request('share', { tabId: tab.id, origin: new URL(tab.url).origin, owner: 'agent:fixture' });
  await send('release', 'browser_release_tab', { tabId: tab.id });
  await setImmediate();
  await send('reply', 'browser_chat_reply', { messageId: chat.result.id, text: 'Hello' });
  await setImmediate();
  const state = await sidebar.request('state', { windowId: tab.windowId });
  assert.deepEqual(state.result.chat.messages, [
    { role: 'user', text: 'Hi' },
    { role: 'assistant', text: 'Hello', agent: 'Test browser agent', agentColor: state.result.agents[0].color },
  ]);
  assert.deepEqual(state.result.agents, [{
    id: 'agent:fixture', label: 'Test browser agent', color: 'accent', acting: false, following: false, tabs: [], steps: [{ key: 'stepReleaseTab' }],
  }]);
  await sidebar.request('clear-chat', { windowId: tab.windowId });
  const cleared = await sidebar.request('state', { windowId: tab.windowId });
  assert.equal(cleared.result.chat, undefined);
  const panelPoll = await sidebar.request('call', { name: 'browser_chat_inbox', args: {} });
  assert.match(panelPoll.error, /only available to connected MCP clients/);
}

for (const namespace of ['browser', 'chrome']) test(`the Firefox event page binds its sidebar using ${namespace}`, async (t) => {
  const addon = 'moz-extension://extension-fixture/';
  const onConnect = eventSource();
  const onClicked = eventSource();
  const open = t.mock.fn(async () => {});
  const api = {
    action: { onClicked },
    sidebarAction: { open },
    alarms: { onAlarm: eventSource(), clear: async () => {}, get: async () => undefined },
    permissions: { contains: async () => false, onAdded: eventSource(), onRemoved: eventSource() },
    runtime: { getURL: (file) => addon + file, onConnect, onStartup: eventSource(), onInstalled: eventSource(), onMessage: eventSource() },
    storage: { session: { get: async () => ({}) }, local: { get: async () => ({ 'ainsep-companion-enabled': false }), set: async () => {}, remove: async () => {} } },
    tabs: {
      onRemoved: eventSource(), onUpdated: eventSource(), onActivated: eventSource(),
      query: async () => [],
    },
    webNavigation: { onCompleted: eventSource(), onCommitted: eventSource(), onCreatedNavigationTarget: eventSource(),
      onDOMContentLoaded: eventSource(), onErrorOccurred: eventSource() },
  };
  for (const name of ['browser', 'chrome']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: name === namespace ? api : undefined });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  globals(t, { indexedDB: fakeIndexedDB() });
  await import(`../../../src/firefox/background.js?namespace=${namespace}`);
  const clicked = onClicked.emit();
  assert.equal(open.mock.callCount(), 1);
  await clicked;

  for (const path of ['panel.html', 'chrome/panel.html', 'firefox/panel.html', 'other/platform/panel.html', 'platform/panel.html#other']) {
    const sender = panel(addon + path);
    await onConnect.emit(sender);
    await sender.onMessage.emit({ id: 1, type: 'state' });
    assert.deepEqual(sender.messages, []);
  }
  const sidebar = panel(addon + 'platform/panel.html');
  await onConnect.emit(sidebar);
  assert.equal((await sidebar.request('state')).result.visualActive, false);
  assert.equal((await sidebar.request('visual-start')).error, 'visualUnavailable');
  assert.equal((await sidebar.request('visual-frame')).error, 'visualUnavailable');
  assert.equal((await sidebar.request('visual-stop')).error, undefined);
  await sidebar.onDisconnect.emit();
});

function backgroundPorts(t, visual, dialogs) {
  const names = ['Alarm', 'NavigationCompleted', 'RecordedStep', 'TabRemoved', 'TabReplaced', 'TabUpdated',
    'TabActivated', 'NavigationCommitted', 'PermissionRemoved', 'Startup', 'Installed', 'PanelConnect', 'TabDetached',
    'PopupOpened', 'PageLoadFailed', 'PermissionAdded', 'NotificationClicked'];
  const emitters = Object.fromEntries(names.map((name) => [name, eventSource()]));
  const events = Object.fromEntries(names.map((name) => ['on' + name, emitters[name].addListener]));
  const url = 'https://fixture.test/';
  const tab = { id: 7, url, status: 'complete' };
  const root = { frameId: 0, documentId: 'doc', documentLifecycle: 'active', url };
  const ports = {
    browser: {
      clearOrphanedTabGroups: async () => {},
      injectContextPointers: async () => {},
      followTabAddress: async () => {},
      activeTab: async () => tab,
      tab: async () => tab,
      frames: async () => [root],
      hasAccess: async () => true,
      runInPage: async (_id, _doc, { kind, snapshotId }) => {
        if (kind === 'snapshot') return { title: 'Fixture', elements: [{ ref: snapshotId + ':1', role: 'button', label: 'Go' }] };
        if (kind === 'inspect') return { role: 'button', label: 'Go', signature: 'button' };
        if (kind === 'act') return { dispatched: true };
        return {};
      },
    },
    events,
    capabilities: capabilityProfile('chrome'),
    storage: {
      session: { get: async () => ({}) },
      local: { get: async () => ({ 'ainsep-companion-enabled': false }), set: async () => {}, remove: async () => {} },
      trusted: { get: async () => ({}), set: async () => {} },
    },
    alarms: { clear: async () => {}, get: async () => undefined },
    notifications: { allowed: async () => false, show: async () => false, clear: t.mock.fn(async () => {}) },
    ui: { installActionBehavior: t.mock.fn() },
    recording: visual && { create: () => visual },
    dialogs: dialogs && (() => dialogs),
  };
  const onMessage = eventSource();
  const messages = [];
  const onClose = eventSource();
  let sequence = 0;
  const port = {
    post: t.mock.fn((message) => messages.push(message)),
    onMessage: onMessage.addListener,
    onClose: onClose.addListener,
    close: () => onClose.emit(),
  };
  const request = async (type, fields = {}) => {
    const id = ++sequence;
    await onMessage.emit({ id, type, ...fields });
    return messages.find((message) => message.id === id);
  };
  return { ports, emitters, request, port, tab, messages };
}

test('a click on an alert opens its tab and removes the alert', async (t) => {
  const { ports, emitters } = backgroundPorts(t);
  ports.browser.focusTab = t.mock.fn(async () => {});
  startBackground(ports);
  await emitters.NotificationClicked.emit('ainsep.handoff.7');
  assert.deepEqual(ports.browser.focusTab.mock.calls.map(({ arguments: args }) => args), [[7]]);
  assert.deepEqual(ports.notifications.clear.mock.calls.map(({ arguments: args }) => args), [['ainsep.handoff.7']]);
});

test('background synchronously routes tab events into live consumers and tolerates stale panels', async (t) => {
  const visual = {
    navigation: t.mock.fn(),
    stopTab: t.mock.fn(),
    active: () => false,
    stopPanel() {},
  };
  const error = new Error('watch already stopped');
  const stop = t.mock.fn(async () => { throw error; });
  const watching = async () => ({ watching: true });
  const dialogs = { stop, observed: () => undefined, watch: watching, status: () => ({ watching: true }) };
  const { ports, emitters, request, port, tab } = backgroundPorts(t, visual, dialogs);
  const navigationCommitted = t.mock.fn();
  ports.devtools = { navigationCommitted };
  startBackground(ports);
  await emitters.PanelConnect.emit(port);
  assert.equal(ports.ui.installActionBehavior.mock.callCount(), 1, 'configure the action during startup');
  const share = () => request('share', { tabId: tab.id, origin: new URL(tab.url).origin });
  const watch = async () => {
    const reply = await request('call', { name: 'browser_dialog', args: { action: 'watch', tabId: tab.id } });
    assert.deepEqual(reply.result, { tabId: tab.id, watching: true });
  };
  await share();
  await watch();
  await emitters.TabDetached.emit(tab.id);
  await emitters.NavigationCommitted.emit({ tabId: tab.id, frameId: 1 });
  assert.equal(visual.navigation.mock.callCount(), 0, 'child navigation does not stop top-level capture');
  await emitters.TabUpdated.emit(tab.id, { status: 'loading' });
  assert.equal(stop.mock.callCount(), 0, 'a leave prompt can still open during loading');
  await emitters.NavigationCommitted.emit({ tabId: tab.id, frameId: 0, documentId: 'doc' });
  assert.equal(stop.mock.callCount(), 0, 'a watch the agent asked for lasts as long as the tab share');
  await watch();
  await emitters.TabRemoved.emit(tab.id);
  await share();
  await watch();
  await emitters.TabReplaced.emit(99, tab.id);
  assert.equal((await request('state')).result.active.owner, undefined, 'tab replacement releases the removed tab');
  assert.equal(visual.navigation.mock.callCount(), 2, 'notify recording of commits and loading');
  assert.equal(visual.stopTab.mock.callCount(), 1, 'route debugger detach to recording');
  assert.equal(stop.mock.callCount(), 2, 'attempt dialog cleanup on removal and replacement');
  assert.deepEqual(
    navigationCommitted.mock.calls.map(({ arguments: [event] }) => event.frameId),
    [1, 0],
    'route commits to the browser activity adapter',
  );
  port.post.mock.mockImplementation(() => { throw new Error('panel disconnected'); });
  const beforeActivation = port.post.mock.callCount();
  await emitters.TabActivated.emit({ tabId: 7, windowId: 1 });
  assert.deepEqual(port.post.mock.calls.slice(beforeActivation).map(({ arguments: args }) => args), [[{ event: 'changed' }]],
    'try to notify the stale panel before removing it');
  const before = port.post.mock.callCount();
  await emitters.TabUpdated.emit(tab.id, { mutedInfo: {} });
  await emitters.PermissionRemoved.emit();
  assert.equal(port.post.mock.callCount(), before, 'drop a panel that cannot receive notifications');
});

test('background connects recording to workflow events and handles absent visual and dialog ports', async (t) => {
  const { ports, emitters, request, port, tab, messages } = backgroundPorts(t);
  startBackground(ports, { newId: () => '00000000-0000-4000-8000-000000000001' });
  await emitters.PanelConnect.emit(port);
  await request('share', { tabId: tab.id, origin: new URL(tab.url).origin });
  await request('workflow-record', { tabId: tab.id });
  const snapshot = await request('call', { name: 'browser_snapshot', args: { tabId: tab.id } });
  const [{ ref }] = snapshot.result.frames[0].elements;
  const call = await request('call', { name: 'browser_click', args: { tabId: tab.id, ref } });
  assert.equal(call.result.dispatched, true, 'dispatch the action directly');
  await emitters.RecordedStep.emit({ id: 'stale' }, { url: tab.url });
  assert.equal((await request('state')).result.workflows.recording.count, 1, 'record the dispatched action');
  await emitters.NavigationCommitted.emit({ tabId: tab.id, frameId: 0, documentId: 'doc' });
  await emitters.NavigationCompleted.emit({ tabId: tab.id, frameId: 0, documentId: 'doc', url: tab.url });
  await emitters.Alarm.emit({ name: 'skip' });
  await emitters.TabDetached.emit(tab.id);
  await emitters.TabUpdated.emit(tab.id, { url: tab.url });
  const count = messages.length;
  await emitters.TabUpdated.emit(tab.id, { mutedInfo: {} });
  assert.equal(messages.length, count, 'irrelevant updates do not notify panels');
  await emitters.TabRemoved.emit(tab.id);
  assert.equal((await request('state')).result.active.owner, undefined, 'release without optional ports');
});

test('background handles rejected workflow storage, alarms and navigation recording', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { ports, emitters, request, port, tab } = backgroundPorts(t, undefined, { stop: () => undefined });
  const browserTab = ports.browser.tab;
  const fault = new Error('workflow storage unavailable');
  const readRecord = ports.storage.trusted.get;
  ports.storage.trusted.get = async (key) => {
    if (key === 'ainsepWorkflows') throw fault;
    return readRecord(key);
  };
  startBackground(ports);
  await emitters.PanelConnect.emit(port);
  await request('share', { tabId: tab.id, origin: new URL(tab.url).origin });
  await request('workflow-record', { tabId: tab.id });
  ports.browser.tab = async () => { throw new Error('navigation tab disappeared'); };
  await emitters.NavigationCompleted.emit({ tabId: tab.id, frameId: 0, documentId: 'new', url: tab.url });
  await emitters.Alarm.emit({ name: 'ainsep.workflow.check' });
  await setImmediate();
  assert.deepEqual(logged.mock.calls.map(({ arguments: args }) => args), [[fault.message], [fault.message]],
    'log only the messages when alarm restore and handling reject while tolerating a vanished recording tab');
  ports.browser.tab = browserTab;
  await emitters.NavigationCommitted.emit({ tabId: tab.id, frameId: 0, documentId: 'doc' });
  await emitters.TabRemoved.emit(tab.id);
  assert.equal((await request('state')).result.active.owner, undefined, 'allow dialog cleanup without a pending promise');
});

test('workflow alarm logging uses a fixed message for a non-Error rejection', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { ports } = backgroundPorts(t);
  const readRecord = ports.storage.trusted.get;
  ports.storage.trusted.get = (key) => key === 'ainsepWorkflows' ? Promise.reject(null) : readRecord(key);
  startBackground(ports);
  await setImmediate();
  assert.deepEqual(logged.mock.calls.map(({ arguments: args }) => args), [['Workflow alarm failed.']],
    'report a non-Error rejection without printing its value or treating it as an Error');
});

test('background routes the shortcut and recording services and a user takeover', async (t) => {
  const reply = t.mock.fn(async ({ input }) => ({ status: input.action }));
  const visual = { call: reply, active: () => false, stopPanel() {}, stopTab() {} };
  const { ports, emitters, request, port, tab } = backgroundPorts(t, visual);
  startBackground(ports);
  await emitters.PanelConnect.emit(port);
  const call = async (name, args) => (await request('call', { name, args })).result;
  assert.deepEqual(await call('browser_shortcuts', { action: 'list' }), { shortcuts: [] });
  assert.deepEqual(await call('browser_settings', { action: 'set_appearance', appearance: 'dark' }), {
    action: 'set_appearance',
    appearance: 'dark',
    saved: true,
  });
  assert.deepEqual(await call('browser_record', { action: 'start', tabId: tab.id }), { status: 'start' });
  assert.deepEqual(reply.mock.calls.map(({ arguments: [request] }) => request.input), [{ action: 'start', tabId: tab.id }]);
  await request('share', { tabId: tab.id, origin: new URL(tab.url).origin });
  assert.equal((await request('take-over', { tabId: tab.id + 1 })).error, 'activeTabChanged');
  assert.equal((await request('take-over', { tabId: tab.id })).result.status, 'waiting_for_user');
  const { handoffs: [card] } = (await request('state')).result;
  assert.equal((await request('resume-handoff', { tabId: tab.id, handoffId: card.id })).error, undefined);
  assert.deepEqual((await request('state')).result.handoffs, []);
});

test('a controller with no recording port reports that the operation is unavailable', async (t) => {
  const { ports, emitters, request, port, tab } = backgroundPorts(t);
  startBackground(ports);
  await emitters.PanelConnect.emit(port);
  assert.equal((await request('call', { name: 'browser_record', args: { action: 'start', tabId: tab.id } })).error,
    'This tool is unavailable in this browser.');
});

test('logs a task alarm failure without exposing a thrown value', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { ports } = backgroundPorts(t);
  ports.storage.session.get = async () => { throw null; };
  startBackground(ports);
  await setImmediate();
  assert.deepEqual(logged.mock.calls.map(({ arguments: args }) => args), [['Sidebar task storage failed.']]);
});

test('the background releases detached task owners and preserves attached ones', async (t) => {
  const { ports, emitters, request, port, tab } = backgroundPorts(t);
  const model = { provider: 'openai', endpoint: 'https://fixture.test/model', model: 'fixture' };
  const local = {};
  ports.storage.local = {
    get: async (key) => ({ [key]: structuredClone(local[key]) }),
    set: async (items) => Object.assign(local, structuredClone(items)),
    remove: async (key) => { delete local[key]; },
  };
  const session = {};
  ports.storage.session = {
    get: async (key) => ({ [key]: structuredClone(session[key]) }),
    set: async (items) => Object.assign(session, structuredClone(items)),
  };
  const trusted = {};
  ports.storage.trusted = {
    get: async (key) => ({ [key]: structuredClone(trusted[key]) }),
    set: async (items) => Object.assign(trusted, structuredClone(items)),
  };
  ports.alarms.create = async () => {};
  const followUp = Promise.withResolvers();
  const fetcher = t.mock.fn(async () => new Response('{"choices":[{"message":{"content":"Done"}}]}'));
  fetcher.mock.mockImplementationOnce(() => followUp.promise, 1);
  let n = 0;
  startBackground(ports, { fetcher, newId: () => String(++n) });
  await emitters.PanelConnect.emit(port);
  await request('share', { tabId: tab.id, origin: new URL(tab.url).origin });
  await request('key-save', { name: 'Fixture', key: '', ...model });
  assert.equal(trusted.ainsepKeys.entries.length, 1);
  assert.equal('ainsepKeys' in local, false, 'content scripts can write local storage');
  await request('start-chat', { prompt: 'Complete while open', windowId: 7 });
  await setImmediate();
  const { result: state } = await request('state', { windowId: 7 });
  assert.equal(state.tasks[0].outcome, 'completed');
  assert.equal(state.active.owner, state.panel);

  await request('start-chat', { prompt: 'Complete while closed', windowId: 7 });
  port.close();
  followUp.resolve(new Response('{"choices":[{"message":{"content":"Done while closed"}}]}'));
  await setImmediate();
  const next = backgroundPorts(t);
  await emitters.PanelConnect.emit(next.port);
  const { result: reopened } = await next.request('state', { windowId: 7 });
  assert.equal(reopened.active.owner, undefined);
  assert.equal(reopened.tasks[0].result, 'Done while closed');
});

test('background reports orphan cleanup failures during boot, startup and installation', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const { ports, emitters } = backgroundPorts(t);
  let attempts = 0;
  ports.browser.clearOrphanedTabGroups = async () => {
    throw new Error('Orphan cleanup failed ' + ++attempts);
  };
  startBackground(ports);
  await emitters.Startup.emit();
  await emitters.Installed.emit();
  await setImmediate();
  assert.deepEqual(logged.mock.calls.map(({ arguments: [message] }) => message), [
    'Orphan cleanup failed 1', 'Orphan cleanup failed 2', 'Orphan cleanup failed 3',
  ]);
});

test('background reports rejected recording cleanup and continues releasing disconnected owners', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const visual = {
    async navigation() { throw new Error('Navigation cleanup failed'); },
    async stopTab() { throw new Error('Tab cleanup failed'); },
    async disconnect() { throw new Error('Disconnect cleanup failed'); },
    stopPanel() {},
    active: () => false,
  };
  const { ports, emitters, port, request, tab } = backgroundPorts(t, visual);
  startBackground(ports);
  await emitters.PanelConnect.emit(port);
  await request('share', { tabId: tab.id, origin: new URL(tab.url).origin });
  await emitters.NavigationCommitted.emit({ tabId: tab.id, frameId: 0, documentId: 'doc' });
  await emitters.TabUpdated.emit(tab.id, { status: 'loading' });
  await emitters.TabDetached.emit(tab.id);
  await port.close();
  await setImmediate();
  assert.deepEqual(logged.mock.calls.map(({ arguments: [message] }) => message).sort(), [
    'Disconnect cleanup failed', 'Navigation cleanup failed', 'Navigation cleanup failed',
    'Tab cleanup failed',
  ]);
});

test('browser-menu delivery reports success, missing agents and a refused protected capture in its window', async (t) => {
  const { ports, emitters, port, request, tab } = backgroundPorts(t);
  const intake = eventSource();
  const outgoing = t.mock.fn();
  const attach = t.mock.fn();
  ports.ui.openSidebar = t.mock.fn(async () => {});
  ports.shareMenu = { attach, update: async () => {} };
  ports.nativeChannel = {
    connect: () => ({ post: outgoing, disconnect() {}, onMessage: intake.addListener, onClose() {} }),
  };
  ports.browser.runInFrames = async (_id, [target]) => [{ documentId: target.documentId, result: { text: 'Selection' } }];
  ports.browser.captureVisiblePicture = async () => { throw new Error('Browser denied capture'); };
  tab.windowId = 3;
  startBackground(ports);
  await emitters.PanelConnect.emit(port);
  const [menu] = attach.mock.calls[0].arguments;
  await menu({ tab, mode: 'selection' });
  assert.deepEqual(ports.ui.openSidebar.mock.calls[0].arguments, [3]);
  const notice = async () => (await request('state', { windowId: 3 })).result.pageSendNotice;
  assert.equal(await notice(), 'pageSendNoAgent');
  await request('connect');
  await intake.emit({ type: 'hello', version: bridgeVersion });
  await intake.emit({ type: 'session-start', owner: 'fixture', label: 'Agent' });
  await menu({ tab, owner: 'agent:fixture', mode: 'selection' });
  assert.equal(await notice(), 'pageSendComplete');
  await intake.emit({ type: 'call', owner: 'fixture', id: 'shared', name: 'browser_chat_inbox', args: { waitMs: 0 } });
  await setImmediate();
  const reply = outgoing.mock.calls.map(({ arguments: [message] }) => message).find(({ id }) => id === 'shared');
  assert.equal(reply.result.messages[0].text, 'Selection');
  tab.url = 'chrome://settings/';
  await menu({ tab, owner: 'agent:fixture', mode: 'picture' });
  assert.equal(await notice(), 'pagePictureUnavailable');
});
