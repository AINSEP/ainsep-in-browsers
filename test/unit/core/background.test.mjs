import assert from 'node:assert/strict';
import test from 'node:test';

function eventSource() {
  const listeners = [];
  return {
    addListener: (handler) => listeners.push(handler),
    emit: async (...args) => Promise.all(listeners.map((handler) => handler(...args))),
  };
}

function panel(url) {
  const onMessage = eventSource();
  const inbox = [];
  let sequence = 0;
  return {
    name: 'ainsep-panel',
    sender: { url },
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
  const tab = { id: 7, title: 'Fixture', url: 'https://fixture.test/' };
  const origin = new URL(tab.url).origin;
  const panelUrl = 'chrome-extension://extension-fixture/platform/panel.html';
  const settings = {};
  const api = {
    action: {},
    alarms: { onAlarm: eventSource() },
    debugger: { onEvent: eventSource(), onDetach: eventSource() },
    permissions: { contains: async () => true, onRemoved: eventSource() },
    runtime: {
      id: 'extension-fixture',
      getManifest: () => ({ manifest_version: 3 }),
      getURL: (file) => 'chrome-extension://extension-fixture/' + file,
      onStartup: eventSource(),
      onMessage: eventSource(),
      onConnect: eventSource(),
    },
    sidePanel: { setPanelBehavior: t.mock.fn(async () => {}) },
    storage: {
      local: {
        get: async (key) => ({ [key]: settings[key] }),
        set: async (update) => Object.assign(settings, update),
      },
    },
    tabs: {
      query: async ({ windowId }) => windowId === 4 ? [tab] : [],
      get: async (id) => { assert.equal(id, tab.id); return tab; },
      onRemoved: eventSource(), onReplaced: eventSource(), onUpdated: eventSource(), onActivated: eventSource(),
    },
    webNavigation: {
      onCompleted: eventSource(), onCommitted: eventSource(),
      getAllFrames: async () => [{ frameId: 0, documentId: 'fixture-document', documentLifecycle: 'active', url: tab.url }],
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: api });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else delete globalThis.chrome;
  });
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

  const first = panel(panelUrl);
  const second = panel(panelUrl);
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
  assert.equal((await first.request('release', { tabId: tab.id, windowId: 9 })).error, 'The active tab changed.');
  assert.equal((await first.request('unknown')).error, 'Unknown panel request.');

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
});

for (const namespace of ['browser', 'chrome']) test(`the Firefox event page binds its sidebar using ${namespace}`, async (t) => {
  const addon = 'moz-extension://extension-fixture/';
  const onConnect = eventSource();
  const onClicked = eventSource();
  const open = t.mock.fn(async () => {});
  const api = {
    action: { onClicked },
    sidebarAction: { open },
    alarms: { onAlarm: eventSource() },
    permissions: { onRemoved: eventSource() },
    runtime: { getURL: (file) => addon + file, onConnect, onStartup: eventSource(), onMessage: eventSource() },
    storage: { local: { get: async () => ({}) } },
    tabs: {
      onRemoved: eventSource(), onUpdated: eventSource(), onActivated: eventSource(),
      query: async () => [],
    },
    webNavigation: { onCompleted: eventSource(), onCommitted: eventSource() },
  };
  for (const name of ['browser', 'chrome']) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value: name === namespace ? api : undefined });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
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
  assert.equal((await sidebar.request('visual-start')).error, 'Clip recording is unavailable in this browser.');
  assert.equal((await sidebar.request('visual-frame')).error, 'Clip recording is unavailable in this browser.');
  assert.equal((await sidebar.request('visual-stop')).error, undefined);
  await sidebar.onDisconnect.emit();
});
