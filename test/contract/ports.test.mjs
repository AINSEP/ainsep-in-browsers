import { pageEntry } from '../../src/core/page/operations.js';
import english from '../../src/core/locales/en.json' with { type: 'json' };
import { sidebarLanguages } from '../../src/core/sidebar-language.js';
import { createNotifications } from '../../src/webext/notifications.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeApi } from '../fixtures/extension-api.mjs';
import { createChromePorts } from '../../src/chrome/ports.js';
import { observeVisualPointer } from '../../src/chrome/visual/visual-pointer.js';
import { frameGeometry } from '../../src/core/page/frame-geometry.js';
import { operateOnDocument } from '../../src/core/page/page.js';
import { pageMetricsEntry } from '../../src/core/page/page-metrics.js';
import { createFirefoxPorts } from '../../src/firefox/ports.js';
import { fakeIndexedDB } from '../fixtures/indexed-db.mjs';
import { startBackground } from '../../src/core/background.js';
import { bridgeVersion } from '../../src/protocol/tools.js';

const required = {
  browser: [
    'tab',
    'openTabs',
    'activeTab',
    'frames',
    'hasAccess',
    'observeNetwork',
    'navigate',
    'goBack',
    'goForward',
    'reload',
    'openTab',
    'openBackgroundTab',
    'focusTab',
    'activateTab',
    'captureVisiblePicture',
    'tabIcon',
    'closeTab',
    'clearOrphanedTabGroups',
    'followTabAddress',
    'injectContextPointers',
    'groupTab',
    'renameAgentGroups',
    'ungroupTab',
    'setAgentGlow',
    'runInPage',
    'runInFrames',
    'frameGeometry',
    'pageText',
    'pageOperation',
    'readFile',
    'inflate',
    'resizeWindow',
  ],
  files: [
    'download',
    'readDownload',
    'saveGenerated',
    'watchStartedDownload',
    'onStartedDownload',
    'findStartedDownloads',
  ],
  clipboard: ['read', 'write'],
  nativeChannel: ['connect'],
  panelChannel: ['connect'],
  alarms: ['create', 'get', 'clear'],
  permissions: ['request'],
  notifications: ['allowed', 'show', 'clear'],
  shareMenu: ['update', 'attach'],
  ui: ['currentWindow', 'installActionBehavior', 'openSidebar', 'setBadge'],
  events: [
    'onPanelConnect',
    'onStartup',
    'onInstalled',
    'onAlarm',
    'onTabRemoved',
    'onTabReplaced',
    'onTabUpdated',
    'onTabActivated',
    'onPopupOpened',
    'onNavigationCommitted',
    'onNavigationCompleted',
    'onPageLoadFailed',
    'onPermissionAdded',
    'onPermissionRemoved',
    'onNotificationClicked',
    'onRecordedStep',
  ],
};

test('both browser profiles expose popup discovery and adoption with browser-reported opener identity', () => {
  for (const [browser, createPorts] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const handlers = new Map();
    const { api } = fakeApi(browser, (name, listener) => handlers.set(name, listener));
    const { events, capabilities } = createPorts(api);
    const { action, popupTabId } = capabilities.tools().find(({ name }) => name === 'browser_tab')
      .inputSchema.properties;
    assert.deepEqual(action.enum, ['open', 'focus', 'close', 'list_popups', 'adopt_popup']);
    assert.deepEqual(popupTabId, { type: 'integer', minimum: 1 });
    const list = { action: 'list_popups', tabId: 7 };
    const adopt = { action: 'adopt_popup', tabId: 7, popupTabId: 8 };
    assert.deepEqual(capabilities.validateCall('browser_tab', list), list);
    assert.deepEqual(capabilities.validateCall('browser_tab', adopt), adopt);
    assert.throws(() => capabilities.validateCall('browser_tab', { ...list, popupTabId: 8 }), /Provide popupTabId/);
    assert.throws(
      () => capabilities.validateCall('browser_tab', { ...adopt, popupTabId: undefined }),
      /Invalid popupTabId/,
    );
    assert.throws(
      () => capabilities.validateCall('browser_tab', { ...list, action: 'adopt_popup' }),
      /Provide popupTabId/,
    );
    const observed = [];
    events.onPopupOpened((target) => observed.push(target));
    handlers.get('webNavigation.onCreatedNavigationTarget')({ sourceTabId: 7, tabId: 8, url: 'https://fixture.test' });
    assert.deepEqual(observed, [{ openerTabId: 7, tabId: 8 }]);
  }
});

test('Chrome uses its favicon service and Firefox uses its tab image without issuing requests', () => {
  const page = 'https://fixture.test/docs?q=1&demo=2';
  const data = 'data:image/png;base64,AQID';
  const { api: chromeApi } = fakeApi('chrome');
  const { api: firefoxApi } = fakeApi('firefox');
  const chrome = createChromePorts(chromeApi).browser;
  const firefox = createFirefoxPorts(firefoxApi).browser;
  const url = new URL(chrome.tabIcon({ url: page, favIconUrl: data }));
  assert.equal(url.pathname, '/_favicon/');
  assert.equal(url.searchParams.get('pageUrl'), page);
  assert.equal(url.searchParams.get('size'), '16');
  assert.equal(chrome.tabIcon(), undefined);
  assert.equal(chrome.tabIcon({ url: page }), undefined);
  assert.equal(chrome.tabIcon({ favIconUrl: data }), undefined);
  assert.equal(firefox.tabIcon({ favIconUrl: data }), data);
  assert.equal(firefox.tabIcon(), undefined);
  assert.equal(firefox.tabIcon({}), undefined);
  assert.equal(firefox.tabIcon({ favIconUrl: 'https://fixture.test/favicon.ico' }), undefined);
});

test('a context-menu gesture can show the sidebar and tolerate a browser refusal', async (t) => {
  const { api: chromeApi } = fakeApi('chrome');
  const { api: firefoxApi } = fakeApi('firefox');
  const open = t.mock.fn(async () => {
    throw new Error('Window closed');
  });
  chromeApi.sidePanel.open = open;
  firefoxApi.sidebarAction.open = open;
  await createChromePorts(chromeApi).ui.openSidebar(17);
  await createFirefoxPorts(firefoxApi).ui.openSidebar(17);
  assert.deepEqual(
    open.mock.calls.map(({ arguments: args }) => args),
    [[{ windowId: 17 }], []],
  );
});

test('both picture ports return PNG data from the active tab in the requested window', async (t) => {
  for (const [name, ports] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(name);
    const capture = t.mock.fn(async () => 'data:image/png;base64,AQID');
    api.tabs.captureVisibleTab = capture;
    assert.deepEqual(await ports(api).browser.captureVisiblePicture(17), { mimeType: 'image/png', data: 'AQID' });
    assert.deepEqual(capture.mock.calls[0].arguments, [17, { format: 'png' }]);
  }
});

test('both browser profiles publish the same stable tool error codes and retry guidance', () => {
  for (const [browser, createPorts] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(browser);
    assert.deepEqual(createPorts(api).capabilities.toolFailures, {
      staleRef: { code: 'STALE_REF', retryable: true },
      pageReadExpired: { code: 'PAGE_READ_EXPIRED', retryable: true },
      navigation: { code: 'NAVIGATION_CHANGED', retryable: false },
      noAccess: { code: 'NO_ACCESS', retryable: false },
      timeout: { code: 'TIMEOUT', retryable: false },
      tabClosed: { code: 'TAB_CLOSED', retryable: false },
      invalidPattern: { code: 'INVALID_PATTERN', retryable: false },
      unsupportedCapability: { code: 'UNSUPPORTED_CAPABILITY', retryable: false },
      artifactNotFound: { code: 'ARTIFACT_NOT_FOUND', retryable: false },
      invalidCombination: { code: 'INVALID_COMBINATION', retryable: false },
      traceBusy: { code: 'TRACE_BUSY', retryable: true },
      developerSessionEnded: { code: 'DEVELOPER_SESSION_ENDED', retryable: false },
      requestNotFound: { code: 'REQUEST_NOT_FOUND', retryable: false },
    });
  }
});

test('both browser profiles support element, navigation and tracked download waits', () => {
  for (const [browser, createPorts] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(browser);
    const { files, capabilities } = createPorts(api);
    const tools = new Map(capabilities.tools().map((tool) => [tool.name, tool.inputSchema.properties]));
    assert.equal(typeof files.readDownload, 'function');
    assert.equal(typeof files.saveGenerated, 'function');
    const wait = tools.get('browser_wait');
    assert.deepEqual(wait.downloadId, { type: 'integer', minimum: 0 });
    for (const input of [
      { tabId: 7, selector: '#ready', until: 'visible', frameId: 0 },
      { tabId: 7, until: 'navigation_committed', url: 'https://fixture.test/ready' },
      { tabId: 7, until: 'download_complete', downloadId: 0 },
      { tabId: 7, until: 'download_started', watchId: '00000000-0000-4000-8000-000000000000' },
      { tabId: 7, until: 'network_idle', timeoutMs: 100 },
    ]) {
      assert.ok(wait.until.enum.includes(input.until));
      assert.deepEqual(capabilities.validateCall('browser_wait', input), input);
    }
    const download = { tabId: 7, url: 'https://fixture.test/report', startOnly: true };
    assert.equal(tools.get('browser_download').startOnly.type, 'boolean');
    assert.deepEqual(capabilities.validateCall('browser_download', download), download);
  }
});

function verifyRequired(ports) {
  for (const [port, methods] of Object.entries(required)) {
    for (const method of methods) assert.equal(typeof ports[port][method], 'function', `${port}.${method}`);
  }
  for (const namespace of ['local', 'session', 'trusted']) {
    assert.equal(typeof ports.storage[namespace].get, 'function');
    assert.equal(typeof ports.storage[namespace].set, 'function');
  }
}

function verifyOptional(ports) {
  const tools = new Map(ports.capabilities.tools().map((tool) => [tool.name, tool]));
  const supportsInput = Boolean(tools.get('browser_press').inputSchema.properties.native);
  assert.equal(Boolean(ports.nativeInput), supportsInput);
  for (const name of ['browser_hover', 'browser_drag', 'browser_pointer', 'browser_mouse']) {
    assert.equal(typeof ports.nativeInput?.pointer === 'function', tools.has(name));
  }
  assert.equal(typeof ports.nativeInput?.keyboard === 'function', supportsInput);
  assert.equal(typeof ports.nativeInput?.keys === 'function', tools.has('browser_keyboard'));
  assert.equal(typeof ports.nativeInput?.insertText === 'function', tools.has('browser_keyboard'));
  assert.equal(typeof ports.nativeInput?.typeText === 'function', tools.has('browser_keyboard'));
  assert.equal(typeof ports.nativeInput?.wheel === 'function', tools.has('browser_mouse'));
  assert.equal(typeof ports.capture?.screenshot === 'function', tools.has('browser_screenshot'));
  assert.equal(typeof ports.capture?.open === 'function', tools.has('browser_screenshot'));
  assert.equal(typeof ports.dialogs === 'function', tools.has('browser_dialog'));
  assert.equal(typeof ports.diagnostics === 'function', tools.has('browser_diagnostics'));
  verifyAgentTools(ports, tools);
  assert.equal(typeof ports.files.exportPdf === 'function', tools.has('browser_pdf'));
  // The page tree read runs through the required page port, so every browser that can run page code advertises it.
  assert.equal(typeof ports.browser.runInPage === 'function', tools.has('browser_read_page'));
  assert.equal(typeof ports.browser.fillField === 'function', tools.has('browser_form_fill'));
  const upload = tools.get('browser_upload');
  assert.ok(upload.inputSchema.properties.paths, 'both companion profiles accept local upload paths');
  assert.equal(
    typeof ports.nativeInput?.upload === 'function',
    Boolean(upload.inputSchema.properties.chooser),
    'only a browser that can observe a file chooser advertises chooser-backed uploads',
  );
  verifyDevtools(ports.devtools, tools);
  // browser_open uses the required tab members, so every engine that loads must advertise it.
  assert.ok(tools.has('browser_open'), 'advertise agent-opened tabs');
  assert.equal(typeof ports.browser.pageText, 'function', 'browser_open can read the pages it opens');
}

function verifyAgentTools(ports, tools) {
  assert.equal(typeof ports.recording?.create === 'function', tools.has('browser_record'));
  if (ports.recording) {
    assert.ok(tools.has('browser_screenshot'), 'recording requires masked capture');
    for (const member of ['start', 'add', 'finish', 'discard', 'export']) {
      assert.equal(typeof ports.recording.encode[member], 'function');
    }
  }
  assert.equal(typeof ports.browser.activeTab, 'function', 'sidebar chat adds active tab context');
  assert.equal(typeof ports.storage.session.set, 'function', 'sidebar replies use the session transcript');
  assert.equal(typeof ports.storage.trusted.set, 'function', 'shortcuts use extension-only storage');
  assert.equal(typeof ports.browser.runInPage, 'function', 'handoff can verify the new document');
  for (const name of [
    'browser_chat_inbox',
    'browser_chat_reply',
    'browser_shortcuts',
    'browser_handoff',
    'list_connected_browsers',
    'select_browser',
    'switch_browser',
  ]) {
    assert.ok(tools.has(name), name);
  }
}

function verifyDevtools(devtools, tools) {
  const members = [
    'evaluate',
    'evaluateElement',
    'startLog',
    'readLog',
    'consoleFeed',
    'networkRecords',
    'openNetworkRoutes',
    'networkRoutes',
    'stopLog',
    'tracking',
  ];
  const complete = members.every((member) => typeof devtools?.[member] === 'function');
  assert.equal(Boolean(devtools), complete, 'the developer tools port is complete or absent');
  for (const name of ['browser_evaluate', 'browser_console', 'browser_network']) {
    assert.equal(complete, tools.has(name), name);
  }
}

const toolNames = [
  'browser_request_tab',
  'browser_open',
  'browser_list_tabs',
  'browser_chat_inbox',
  'browser_chat_reply',
  'browser_snapshot',
  'browser_extract',
  'browser_click',
  'browser_dismiss',
  'browser_type',
  'browser_press',
  'browser_scroll',
  'browser_history',
  'browser_select',
  'browser_fill_form',
  'browser_form_fill',
  'browser_list_attachments',
  'browser_upload',
  'browser_artifact',
  'browser_screenshot',
  'browser_pointer',
  'browser_record',
  'browser_shortcuts',
  'browser_settings',
  'list_connected_browsers',
  'select_browser',
  'switch_browser',
  'browser_handoff',
  'browser_navigate',
  'browser_hover',
  'browser_drag',
  'browser_check',
  'browser_find',
  'browser_element',
  'browser_wait',
  'browser_verify',
  'browser_page_metrics',
  'browser_tab',
  'browser_dialog',
  'browser_diagnostics',
  'browser_pdf',
  'browser_download',
  'browser_fetch',
  'browser_batch',
  'browser_release_tab',
  'browser_evaluate',
  'browser_webmcp',
  'browser_console',
  'browser_network',
  'browser_page_text',
  'browser_resize',
  'browser_keyboard',
  'browser_mouse',
  'browser_read_page',
  'browser_clipboard',
  'browser_emulate',
  'browser_storage',
  'browser_webauthn',
];
const exclusions = {
  chrome: [],
  firefox: ['browser_dialog', 'browser_emulate', 'browser_record', 'browser_webauthn', 'browser_webmcp'],
};

for (const [name, label, buildPorts, toolCount] of [
  ['chrome', 'AINSEP in Chrome', createChromePorts, 58],
  ['firefox', 'AINSEP in Firefox', createFirefoxPorts, 53],
]) {
  test(`${label} exposes the required ports and exactly its advertised browser capabilities`, () => {
    const { api } = fakeApi(name);
    if (name === 'firefox') {
      for (const key of ['debugger', 'offscreen', 'sidePanel', 'tabGroups']) assert.equal(key in api, false);
    }
    const ports = buildPorts(api);
    assert.equal(ports.label, label);
    const advertised = ports.capabilities.tools().map((tool) => tool.name);
    assert.deepEqual(
      advertised,
      toolNames.filter((tool) => !exclusions[name].includes(tool)),
    );
    assert.deepEqual(toolNames.filter((tool) => !advertised.includes(tool)).sort(), exclusions[name]);
    assert.equal(ports.capabilities.tools().length, toolCount);
    verifyRequired(ports);
    verifyOptional(ports);
    assert.equal(typeof ports.browser.readAccessibilityTree === 'function', name === 'chrome');
    const read = ports.capabilities.tools().find((tool) => tool.name === 'browser_read_page');
    assert.deepEqual(read.inputSchema.properties.source.enum, ['dom', 'engine']);
  });

  test(`${label} passes probe functions and operations to the exact document`, async () => {
    const { api } = fakeApi(name);
    const result = { fixture: true };
    api.scripting = { executeScript: test.mock.fn(async () => [{ documentId: 'fixture-document', result }]) };
    const { browser, recording } = buildPorts(api);
    const probes = [
      [browser.runInPage, operateOnDocument, { kind: 'snapshot' }],
      [browser.runInPage, operateOnDocument, { kind: 'read-tree', incremental: true, offset: 12 }],
      [browser.runInPage, pageMetricsEntry, { kind: 'page-metrics' }],
      [browser.frameGeometry, frameGeometry, { kind: 'measure' }],
      [browser.pageText, pageEntry('read-text'), { kind: 'read-text', origin: 'https://fixture.test', maxChars: 1000 }],
    ];
    if (recording) probes.push([recording.observePointer, observeVisualPointer, { kind: 'pointer' }]);
    for (const [run, func, operation] of probes) {
      assert.equal(await run(7, 'fixture-document', operation), result, `${func.name} returns the page result`);
      assert.deepEqual(
        api.scripting.executeScript.mock.calls.at(-1).arguments,
        [{ target: { tabId: 7, documentIds: ['fixture-document'] }, func, args: [operation] }],
        `${func.name} targets the shared document with its original operation`,
      );
    }
  });
}

function stubGlobal(t, name, descriptor) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, ...descriptor });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

const scenarios = [
  ['chrome', 'chrome'],
  ['chrome', 'browser'],
  ['firefox', 'browser'],
];

for (const [name, namespace] of scenarios) {
  test(`${name} background binds listeners synchronously using the ${namespace} namespace`, async (t) => {
    let yielded = false;
    const handlers = new Map();
    const detachListeners = [];
    const { api, events } = fakeApi(name, (event, listener) => {
      assert.equal(yielded, false, `${event} registered after yielding`);
      handlers.set(event, listener);
      if (event === 'debugger.onDetach') detachListeners.push(listener);
    });
    const expected = Object.entries(events).flatMap(([service, names]) => names.map((event) => `${service}.${event}`));
    const panelBehavior = api.sidePanel && t.mock.method(api.sidePanel, 'setPanelBehavior');
    if (namespace === 'chrome') stubGlobal(t, 'browser', { value: undefined });
    else stubGlobal(t, 'chrome', { get: () => assert.fail('The browser namespace must be preferred') });
    stubGlobal(t, namespace, {
      get() {
        queueMicrotask(() => {
          yielded = true;
        });
        return api;
      },
    });
    // Record what was bound at each storage read. The startup code catches errors from
    // these reads, so an assertion inside the stub would be swallowed.
    const boundAtRead = [];
    const groupScans = [];
    api.storage.local.get = async (key) => {
      boundAtRead.push([...handlers.keys()].sort());
      if (key === 'ainsep-agent-tab-groups') groupScans.push([...handlers.keys()].sort());
      return {};
    };
    api.alarms.get = async () => undefined;
    const group = t.mock.fn();
    api.tabs.group = api.tabs.ungroup = group;
    api.tabGroups = { get: group, update: group };
    api.storage.local.set = async () => {};
    api.runtime.connectNative = t.mock.fn(() => ({
      onDisconnect: { addListener() {} },
      onMessage: { addListener: (listen) => queueMicrotask(() => listen({ type: 'hello', version: bridgeVersion })) },
      postMessage() {},
    }));
    await import(new URL(`../../src/${name}/background.js?namespace=${namespace}`, import.meta.url));
    assert.deepEqual([...handlers.keys()].sort(), expected.sort());
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(boundAtRead.length > 0, 'startup reads storage');
    for (const bound of boundAtRead) assert.deepEqual(bound, expected.sort());
    assert.equal(api.runtime.connectNative.mock.callCount(), 1, 'the background connects before a sidebar opens');
    assert.deepEqual(groupScans.shift(), expected, 'a fresh background scans after binding every listener');
    for (const reason of ['install', 'update']) {
      await handlers.get('runtime.onInstalled')({ reason });
      assert.deepEqual(groupScans.shift(), expected, `${reason} scans for orphaned groups`);
    }
    await handlers.get('runtime.onStartup')();
    assert.deepEqual(groupScans, [expected], 'browser startup also scans for orphaned groups');
    assert.equal(group.mock.callCount(), 0, 'an empty group scan never regroups or ungroups tabs');
    assert.equal(api.runtime.connectNative.mock.callCount(), 1, 'lifecycle events do not duplicate a live port');
    if (name === 'chrome') {
      assert.ok(detachListeners.length > 1, 'the dialog tracker and the background both watch for detach');
      assert.deepEqual(
        panelBehavior.mock.calls.map(({ arguments: args }) => args),
        [[{ openPanelOnActionClick: true }]],
      );
    }
    const action = handlers.get('action.onClicked');
    if (action) {
      const open = t.mock.method(api.sidebarAction, 'open');
      action();
      assert.equal(open.mock.callCount(), 1);
    }
  });
}

test('Chrome clears an active dialog watch before background detach cleanup', async (t) => {
  const listeners = [];
  const { api } = fakeApi('chrome', (event, listener) => {
    if (event === 'debugger.onDetach') listeners.push(listener);
  });
  api.alarms.get = async () => undefined;
  api.alarms.create = async () => {};
  api.debugger.attach = async () => {};
  api.debugger.sendCommand = t.mock.fn(async () => {});
  const tabId = 7;
  const ports = createChromePorts(api);
  const createDialogs = ports.dialogs;
  let dialogs;
  ports.dialogs = (...args) => (dialogs = createDialogs(...args));
  const stopped = t.mock.fn((id) => dialogs.status(id));
  ports.recording.create = () => ({ stopTab: stopped });
  startBackground(ports);
  await dialogs.watch({ tabId, origin: 'https://fixture.test', check: async () => {} });
  assert.equal(dialogs.status(tabId).watching, true);
  for (const listener of listeners) listener({ tabId });
  assert.deepEqual(
    stopped.mock.calls.map(({ arguments: args, result }) => [args, result]),
    [[[tabId], { watching: false, dialog: null, untrustedPageContent: true }]],
  );
  assert.deepEqual(
    api.debugger.sendCommand.mock.calls.map(({ arguments: args }) => args),
    [[{ tabId }, 'Page.enable', undefined]],
  );
});

const browsers = [
  ['chrome', createChromePorts],
  ['firefox', createFirefoxPorts],
];

for (const [name, buildPorts] of browsers) {
  test(`${name}: the workflow channel forwards recorded steps only from the extension`, () => {
    let listener;
    const { api } = fakeApi(name, (event, handler) => {
      assert.equal(event, 'runtime.onMessage');
      listener = handler;
    });
    const receive = test.mock.fn();
    buildPorts(api).events.onRecordedStep(receive);
    const message = { type: 'ainsep-recorded-step' };
    listener(message, { id: 'another-extension' });
    listener({ type: 'unrelated-message' }, { id: api.runtime.id });
    assert.equal(receive.mock.callCount(), 0);
    const sender = { id: api.runtime.id };
    listener(message, sender);
    assert.deepEqual(
      receive.mock.calls.map(({ arguments: args }) => args),
      [[message, sender]],
    );
  });

  test(`${name}: panel connections require the exact name and sidebar URL`, () => {
    let listener;
    const { api } = fakeApi(name, (event, handler) => {
      assert.equal(event, 'runtime.onConnect');
      listener = handler;
    });
    const connect = test.mock.fn();
    buildPorts(api).events.onPanelConnect(connect);
    const url = api.runtime.getURL('platform/panel.html');
    listener({ name: 'other-panel', sender: { url } });
    listener({ name: 'ainsep-panel' });
    listener({ name: 'ainsep-panel', sender: { url: url + '?other' } });
    assert.equal(connect.mock.callCount(), 0);

    const postMessage = test.mock.fn();
    listener({ name: 'ainsep-panel', sender: { url }, postMessage });
    assert.equal(connect.mock.callCount(), 1);
    connect.mock.calls[0].arguments[0].post({ event: 'changed' });
    assert.deepEqual(postMessage.mock.calls[0].arguments, [{ event: 'changed' }]);
  });
}

test('native channels read the browser-specific disconnect error inside the event', () => {
  for (const [name, build] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(name);
    const vendor = {
      postMessage: test.mock.fn(),
      disconnect: test.mock.fn(),
      onMessage: { addListener: test.mock.fn() },
      onDisconnect: { addListener: test.mock.fn() },
    };
    let disconnecting = false;
    for (const [target, key, expected] of [
      [api.runtime, 'lastError', 'chrome'],
      [vendor, 'error', 'firefox'],
    ]) {
      Object.defineProperty(target, key, {
        get() {
          assert.equal(name, expected);
          assert.equal(disconnecting, true);
          return { message: `${expected} disconnected` };
        },
      });
    }
    api.runtime.connectNative = test.mock.fn(() => vendor);
    const ports = build(api);
    const host = ports.capabilities.nativeHostName;
    const channel = ports.nativeChannel.connect(host);
    assert.deepEqual(api.runtime.connectNative.mock.calls[0].arguments, [host]);
    const receive = () => {};
    channel.onMessage(receive);
    assert.deepEqual(vendor.onMessage.addListener.mock.calls[0].arguments, [receive]);
    channel.post({ type: 'ready' });
    assert.deepEqual(vendor.postMessage.mock.calls[0].arguments, [{ type: 'ready' }]);
    const close = test.mock.fn();
    channel.onClose(close);
    disconnecting = true;
    vendor.onDisconnect.addListener.mock.calls[0].arguments[0]();
    disconnecting = false;
    assert.deepEqual(close.mock.calls[0].arguments, [`${name} disconnected`]);
    channel.disconnect();
    assert.equal(vendor.disconnect.mock.callCount(), 1);
  }
});

const englishCatalogue = async () => Response.json(english);

test('workflow notifications start on, respect stored settings and tolerate OS rejection', async () => {
  const { api } = fakeApi('firefox');
  api.i18n = { getUILanguage: () => 'en-US' };
  let stored = {};
  api.storage.local.get = async () => stored;
  api.notifications = { create: test.mock.fn(async () => {}) };
  const notifications = createNotifications(api, api.storage.local, { requestCatalogue: englishCatalogue });
  const message = { key: 'phraseFound' };
  assert.equal(await notifications.show('Saved check', message), true);
  assert.deepEqual(api.notifications.create.mock.calls[0].arguments, [
    {
      title: 'Saved check',
      message: 'Phrase found.',
      type: 'basic',
      iconUrl: api.runtime.getURL('core/icons/128.png'),
    },
  ]);
  stored = { ainsepDesktopAlerts: false };
  assert.equal(await notifications.allowed(), false);
  assert.equal(await notifications.show('Saved check', message), false);
  assert.equal(api.notifications.create.mock.callCount(), 1);
  stored = { ainsepLanguage: 'en' };
  api.notifications.create.mock.mockImplementation(async () => {
    throw Error('Desktop alerts blocked');
  });
  assert.equal(
    await notifications.show(
      { key: 'alertHandoffTitle', values: { agent: 'Agent' } },
      { key: 'alertOtherStep', suffix: '\nhttps://fixture.test' },
      'waiting',
    ),
    false,
  );
  const [, alert] = api.notifications.create.mock.calls[1].arguments;
  assert.equal(alert.title, 'Agent needs you');
  assert.equal(alert.message, 'Complete the step, then click Continue in the sidebar.\nhttps://fixture.test');
});

test('trusted records stay out of the storage that content scripts can reach', async () => {
  for (const [browser, createPorts] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(browser);
    api.storage.local.set = test.mock.fn(async () => {});
    api.storage.local.remove = test.mock.fn(async () => {});
    const indexedDB = fakeIndexedDB();
    const { storage } = createPorts(api, { indexedDB });
    await storage.trusted.set({ record: browser });
    assert.deepEqual(await storage.trusted.get('record'), { record: browser });
    assert.equal(indexedDB.records.get('record'), browser);
    assert.equal(api.storage.local.set.mock.callCount(), 0);
    await storage.local.remove('record');
    assert.deepEqual(api.storage.local.remove.mock.calls[0].arguments, ['record']);
    assert.equal(indexedDB.records.get('record'), browser);
  }
});

test('local settings watch ignores session changes and can unsubscribe', () => {
  const { api } = fakeApi('chrome');
  const addListener = test.mock.fn();
  const removeListener = test.mock.fn();
  api.storage.onChanged = { addListener, removeListener };
  const { storage } = createChromePorts(api);
  const listener = test.mock.fn();
  const stop = storage.local.watch(listener);
  const [publish] = addListener.mock.calls[0].arguments;
  const changes = { ainsepAppearance: { newValue: 'dark' } };
  publish(changes, 'session');
  assert.equal(listener.mock.callCount(), 0);
  publish(changes, 'local');
  assert.deepEqual(listener.mock.calls[0].arguments, [changes]);
  stop();
  assert.deepEqual(removeListener.mock.calls[0].arguments, [publish]);
});

test('background notifications fetch a selected catalogue from the extension package', async () => {
  const { api } = fakeApi('chrome');
  api.storage.local.get = async () => ({ ainsepLanguage: 'en-XA' });
  api.notifications = { create: test.mock.fn(async () => {}) };
  const languages = [...sidebarLanguages, { tag: 'en-XA', name: 'Pseudo', dir: 'ltr' }];
  const requestCatalogue = test.mock.fn(async (url) => {
    if (url.pathname.endsWith('/en.json')) return englishCatalogue();
    assert.match(url.pathname, /\/core\/locales\/en-XA\.json$/);
    return Response.json({ alertHandoffTitle: 'Pseudo: {agent}' });
  });
  const local = { get: (key) => api.storage.local.get(key) };
  const notifications = createNotifications(api, local, { languages, requestCatalogue });
  await notifications.show({ key: 'alertHandoffTitle', values: { agent: 'Fixture agent' } }, { key: 'alertOtherStep' });
  assert.equal(requestCatalogue.mock.callCount(), 2);
  const [{ title, message }] = api.notifications.create.mock.calls[0].arguments;
  assert.equal(title, 'Pseudo: Fixture agent');
  assert.equal(message, 'Complete the step, then click Continue in the sidebar.');
});

for (const [name, buildPorts] of browsers) {
  test(`${name}: an alert with an ID can be replaced and cleared`, async () => {
    const { api } = fakeApi(name);
    const notifications = createNotifications(api, api.storage.local, { requestCatalogue: englishCatalogue });
    await notifications.clear('waiting');
    api.notifications = { create: test.mock.fn(async () => {}), clear: test.mock.fn(async () => true) };
    assert.equal(await notifications.allowed(), true);
    assert.equal(await notifications.show('Needs you', 'Sign in.', 'waiting'), true);
    const [id, { title, message }] = api.notifications.create.mock.calls[0].arguments;
    assert.deepEqual({ id, title, message }, { id: 'waiting', title: 'Needs you', message: 'Sign in.' });
    await notifications.clear('waiting');
    assert.deepEqual(api.notifications.clear.mock.calls[0].arguments, ['waiting']);
  });

  test(`${name}: alert clicks bind synchronously with the declared permission`, () => {
    const { api } = fakeApi(name);
    const clicks = [];
    api.notifications = { onClicked: { addListener: (listener) => clicks.push(listener) } };
    const listen = test.mock.fn();
    buildPorts(api).events.onNotificationClicked(listen);
    assert.equal(clicks.length, 1);
    clicks[0]('ainsep.done.7');
    assert.deepEqual(listen.mock.calls[0].arguments, ['ainsep.done.7']);
  });
}

test('Firefox file port reports the completed local path and byte count even if completion beat the download ID', async () => {
  const { api } = fakeApi('firefox');
  const url = 'https://fixture.test/file.txt';
  const payload = 'Download content';
  const filename = '/downloads/ainsep-file (1).txt';
  let blobUrl;
  api.webNavigation.getAllFrames = async () => [{ frameId: 0, documentId: 'doc', url }];
  api.downloads = {
    download: async ({ url: blob }) => {
      blobUrl = blob;
      assert.equal(await (await fetch(blob)).text(), payload);
      return 7;
    },
    search: async ({ id }) => {
      assert.equal(id, 7);
      return [{ state: 'complete', filename, fileSize: payload.length }];
    },
  };
  const { files } = createFirefoxPorts(api, {
    fetcher: async () => Object.defineProperty(new Response(payload), 'url', { value: url }),
  });
  assert.deepEqual(await files.download({ tabId: 4, documentId: 'doc', origin: new URL(url).origin, url }), {
    downloadId: 7,
    path: filename,
    filename: 'ainsep-file (1).txt',
    bytes: payload.length,
    mimeType: 'text/plain',
    complete: true,
  });
  await assert.rejects(fetch(blobUrl));
});

for (const [name, createPorts] of [
  ['chrome', createChromePorts],
  ['firefox', createFirefoxPorts],
]) {
  test(`${name} observes only the selected documents, even when an unshared iframe has the same origin`, async () => {
    const { api } = fakeApi(name);
    const { browser } = createPorts(api);
    const targets = [
      { documentId: 'main', origin: 'https://fixture.test' },
      { documentId: 'frame', origin: 'https://other.test' },
    ];
    const operation = { kind: 'rank-find', query: 'Continue' };
    const main = { documentId: 'main', result: { matches: [] } };
    const unshared = { documentId: 'same-origin-unshared', result: { matches: ['private'] } };
    const executeScript = test.mock.fn(async () => [main, unshared, { result: { matches: [] } }]);
    api.scripting = { executeScript };
    assert.deepEqual(await browser.runInFrames(7, [], operation), []);
    assert.equal(executeScript.mock.callCount(), 0);
    assert.deepEqual(await browser.runInFrames(7, targets, operation), [main]);
    assert.deepEqual(executeScript.mock.calls[0].arguments, [
      {
        target: { tabId: 7, documentIds: ['main', 'frame'] },
        func: operateOnDocument,
        args: [{ ...operation, origins: ['https://fixture.test', 'https://other.test'] }],
      },
    ]);
    const fallback = test.mock.fn(async ({ target }) => {
      if (target.documentIds.length > 1 || target.documentIds[0] === 'frame')
        throw new Error('Host access unavailable');
      return [main];
    });
    api.scripting.executeScript = fallback;
    assert.deepEqual(await browser.runInFrames(7, targets, operation), [main]);
    assert.deepEqual(
      fallback.mock.calls.map(({ arguments: args }) => args),
      [
        executeScript.mock.calls[0].arguments,
        ...targets.map(({ documentId, origin }) => [
          {
            target: { tabId: 7, documentIds: [documentId] },
            func: operateOnDocument,
            args: [{ ...operation, origin }],
          },
        ]),
      ],
    );
  });
}

test('field fills target one exact document', async () => {
  const { api } = fakeApi('chrome');
  const { browser } = createChromePorts(api);
  const fill = test.mock.fn(async () => [{ documentId: 'main', result: { verified: true } }]);
  api.scripting = { executeScript: fill };
  const field = { origin: 'https://fixture.test', label: 'Name', value: 'Ada' };
  assert.deepEqual(await browser.fillField(7, 'main', field), { verified: true });
  assert.deepEqual(
    fill.mock.calls.map(({ arguments: args }) => args),
    [
      [
        {
          target: { tabId: 7, documentIds: ['main'] },
          func: operateOnDocument,
          args: [{ ...field, kind: 'form-field' }],
        },
      ],
    ],
  );
});

test('both browser ports expose the bridge 9 compound schemas and accept larger requests', () => {
  const tabId = 7;
  const snapshotId = '00000000-0000-4000-8000-000000000000';
  const fields = Array.from({ length: 8 }, (_, index) => ({ ref: `${snapshotId}:${index + 1}` }));
  const samples = {
    browser_extract: { tabId, fields: fields.map((_, index) => ({ name: `title${index}`, kind: 'title' })) },
    browser_fill_form: { tabId, fields: fields.map(({ ref }) => ({ ref, kind: 'text', text: 'Example' })) },
    browser_form_fill: { tabId, fields: fields.map(({ ref }) => ({ ref, value: 'Example' })) },
    browser_batch: { steps: fields.map(() => ({ name: 'browser_snapshot', arguments: { tabId } })) },
  };
  for (const [browser, createPorts] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(browser);
    const { capabilities } = createPorts(api);
    const catalogue = new Map(capabilities.tools().map((tool) => [tool.name, tool.inputSchema.properties]));
    for (const [name, input] of Object.entries(samples)) {
      const collection = name === 'browser_batch' ? 'steps' : 'fields';
      assert.equal(catalogue.get(name)[collection].maxItems, undefined, `${browser} ${name} schema`);
      const expected = structuredClone(input);
      assert.deepEqual(
        capabilities.validateCall(name, input),
        expected,
        `${browser} ${name} validation preserves input`,
      );
    }
  }
});

test('both browser profiles hold a click through the pointer port', () => {
  const hold = { type: 'integer', minimum: 1, maximum: 90_000 };
  for (const [browser, createPorts] of browsers) {
    const { capabilities, nativeInput } = createPorts(fakeApi(browser).api);
    const tools = new Map(capabilities.tools().map((tool) => [tool.name, tool]));
    assert.equal(typeof nativeInput.pointer, 'function');
    for (const name of ['browser_click', 'browser_mouse']) {
      assert.deepEqual(tools.get(name).inputSchema.properties.holdMs, hold, `${browser} ${name}`);
      assert.match(tools.get(name).description, /holdMs/, `${browser} ${name}`);
    }
  }
});

test('both browser profiles expose the same modified and separate pointer contracts', () => {
  const tabId = 7;
  const ref = '00000000-0000-4000-8000-000000000000:1';
  const screenshotId = '00000000-0000-4000-8000-000000000000';
  const point = { x: 40, y: 20 };
  const modifiers = ['shift', 'ctrl', 'meta', 'alt'];
  for (const [browser, createPorts] of browsers) {
    const { capabilities, nativeInput } = createPorts(fakeApi(browser).api);
    assert.equal(typeof nativeInput.beginPointer, 'function');
    const valid = [
      ['browser_click', { tabId, ref, modifiers }],
      ['browser_click', { tabId, ref, gesture: 'middle' }],
      ['browser_pointer', { tabId, screenshotId, gesture: 'middle', point, modifiers }],
      ['browser_mouse', { tabId, action: 'press', button: 'middle', point, modifiers }],
      ['browser_mouse', { tabId, action: 'move', point }],
      ['browser_mouse', { tabId, action: 'release', modifiers: [] }],
    ];
    for (const [name, args] of valid) assert.deepEqual(capabilities.validateCall(name, args), args);
    const invalid = [
      [{ action: 'press' }, /viewport point/],
      [{ action: 'move', point, button: 'right' }, /only for press/],
      [{ action: 'release', modifiers: ['alt', 'alt'] }, /Invalid modifiers/],
      [{ action: 'scroll', point, direction: 'up', modifiers }, /does not accept modifiers/],
    ];
    for (const [args, error] of invalid) {
      assert.throws(() => capabilities.validateCall('browser_mouse', { tabId, ...args }), error);
    }
  }
});

test('type and Enter uses the same standalone and nested schema', () => {
  const plain = { tabId: 7, ref: '00000000-0000-4000-8000-000000000000:1', text: '' };
  for (const [platform, createPorts] of browsers) {
    const { capabilities, nativeInput } = createPorts(fakeApi(platform).api);
    assert.equal(typeof nativeInput.enterTarget, platform === 'firefox' ? 'function' : 'undefined');
    for (const args of [plain, { ...plain, enter: false }, { ...plain, enter: true }]) {
      assert.deepEqual(capabilities.validateCall('browser_type', args), args);
      const batch = { steps: [{ name: 'browser_type', arguments: args }] };
      assert.deepEqual(capabilities.validateCall('browser_batch', batch), batch);
    }
  }
});

test('ref evaluation accepts retained output with the same schema in both browsers', () => {
  for (const [platform, createPorts] of browsers) {
    const { capabilities, devtools } = createPorts(fakeApi(platform).api);
    assert.equal(typeof devtools.evaluateElement, 'function');
    const args = {
      tabId: 7,
      expression: 'el => el.tagName',
      ref: '00000000-0000-4000-8000-000000000000:1',
    };
    const validate = (options) => capabilities.validateCall('browser_evaluate', { ...args, ...options });
    assert.deepEqual(validate({}), args);
    assert.deepEqual(validate({ output: 'file', saveAs: 'output.json' }), {
      ...args,
      output: 'file',
      saveAs: 'output.json',
    });
    assert.throws(() => validate({ output: 'artifact', saveAs: 'output.json' }), /only with file output/);
  }
});

test('both profiles validate the computed styles and highlight options', () => {
  const options = { tabId: 7, ref: '00000000-0000-4000-8000-000000000000:1' };
  for (const [platform, createPorts] of browsers) {
    const { capabilities } = createPorts(fakeApi(platform).api);
    const validate = (input) => capabilities.validateCall('browser_element', { ...options, ...input });
    for (const styles of [true, ['--accent', 'color']]) {
      const input = { styles, pseudo: '::before', highlight: 'show', color: '#234' };
      assert.deepEqual(validate(input), { ...options, ...input });
    }
    for (const styles of [false, [], ['color', 'color'], [7]]) {
      assert.throws(() => validate({ styles }), /Invalid styles/);
    }
    assert.throws(() => validate({ pseudo: '::marker' }), /Choose styles/);
    assert.throws(() => validate({ highlight: 'hide', color: '#234' }), /only when showing/);
  }
});

test('both profiles support scoped dismissal through the exact-document port', () => {
  for (const [platform, createPorts] of browsers) {
    const { capabilities, browser } = createPorts(fakeApi(platform).api);
    const args = { tabId: 7, kind: 'cookies', choice: 'decline', frameId: 3 };
    assert.equal(typeof browser.runInPage, 'function');
    assert.deepEqual(capabilities.validateCall('browser_dismiss', args), args);
    assert.throws(() => capabilities.validateCall('browser_dismiss', { ...args, choice: 'unknown' }), /Invalid choice/);
  }
});

test('page fetch is portable and WebMCP uses the Chrome-only native port', () => {
  for (const [platform, createPorts] of browsers) {
    const { browser, capabilities, devtools } = createPorts(fakeApi(platform).api);
    const args = { tabId: 7, url: '/report', format: 'markdown', offset: 2 };
    assert.deepEqual(capabilities.validateCall('browser_fetch', args), args);
    assert.equal(typeof browser.pageOperation, 'function');
    const hasTool = capabilities.tools().some(({ name }) => name === 'browser_webmcp');
    assert.equal(hasTool, platform === 'chrome');
    assert.equal(typeof devtools.siteTools === 'function', hasTool);
  }
});

test('screenshot encoders, output and scale share one effective schema', () => {
  for (const [platform, createPorts] of browsers) {
    const { capabilities } = createPorts(fakeApi(platform).api);
    const args = { tabId: 7, format: 'webp', scale: 'device', quality: 0, output: 'file', saveAs: 'shot.webp' };
    assert.deepEqual(capabilities.validateCall('browser_screenshot', args), args);
    assert.throws(
      () => capabilities.validateCall('browser_screenshot', { ...args, format: 'png' }),
      /PNG does not use/,
    );
    assert.throws(
      () => capabilities.validateCall('browser_screenshot', { ...args, output: 'artifact' }),
      /only with file/,
    );
  }
});

test('both browser captures share the screenshot comparison contract', () => {
  const id = '00000000-0000-4000-8000-000000000000';
  for (const [platform, createPorts] of browsers) {
    const { capabilities, capture } = createPorts(fakeApi(platform).api);
    assert.equal(typeof capture.compareView, 'function');
    assert.equal(typeof capture.compareFiles, 'function');
    assert.equal(typeof capture.fitFile, 'function');
    const args = { action: 'compare', baselineId: id, actualId: id, threshold: 12, diffImage: false };
    assert.deepEqual(capabilities.validateCall('browser_artifact', args), args);
    assert.throws(
      () => capabilities.validateCall('browser_artifact', { action: 'compare', baselineId: id }),
      /actualId/,
    );
    assert.deepEqual(capabilities.validateCall('browser_screenshot', { tabId: 7, changes: true }), {
      tabId: 7,
      changes: true,
    });
  }
});

test('expanded batches use each standalone tool schema on both browsers', () => {
  const tabId = 7;
  const steps = [
    { name: 'browser_mouse', arguments: { tabId, action: 'middle', point: { x: 1, y: 2 } } },
    { name: 'browser_page_text', arguments: { tabId, format: 'markdown' } },
    { name: 'browser_read_page', arguments: { tabId, filter: 'interactive' } },
    { name: 'browser_screenshot', arguments: { tabId, changes: true, scale: 'css', format: 'png' } },
  ];
  for (const [platform, createPorts] of browsers) {
    const { capabilities } = createPorts(fakeApi(platform).api);
    assert.deepEqual(capabilities.validateCall('browser_batch', { steps }), { steps });
    const invalid = [{ name: 'browser_screenshot', arguments: { tabId, format: 'png', quality: 42 } }];
    assert.throws(() => capabilities.validateCall('browser_batch', { steps: invalid }), /PNG does not use/);
  }
});

test('both browser profiles accept incremental page reads through the exact-document port', () => {
  const tabId = 7;
  const since = '00000000-0000-4000-8000-000000000000';
  for (const [platform, createPorts] of browsers) {
    const { capabilities, browser } = createPorts(fakeApi(platform).api);
    assert.equal(typeof browser.runInPage, 'function');
    assert.deepEqual(capabilities.validateCall('browser_read_page', { tabId, since }), { tabId, since });
    assert.throws(
      () => capabilities.validateCall('browser_read_page', { tabId, since, frameId: 0 }),
      /only its read ID/,
    );
    assert.throws(
      () => capabilities.validateCall('browser_read_page', { tabId, since, cursor: `${since}:1` }),
      /only its cursor/,
    );
    assert.throws(() => capabilities.validateCall('browser_read_page', { tabId, since: 'unknown' }), /Invalid since/);
  }
});

test('compound schemas reject element references beyond the three-digit slot limit', () => {
  const tabId = 7;
  const ref = '00000000-0000-4000-8000-000000000000:1000';
  const invalid = [
    ['browser_extract', { tabId, ref, fields: [{ name: 'title', kind: 'title' }] }, 'ref'],
    ['browser_fill_form', { tabId, fields: [{ ref, kind: 'text', text: 'Value' }] }, 'fields'],
    ['browser_form_fill', { tabId, fields: [{ ref, value: 'Value' }] }, 'fields'],
    ['browser_batch', { steps: [{ name: 'browser_element', arguments: { tabId, ref } }] }, 'ref'],
  ];
  for (const [browser, createPorts] of browsers) {
    const { capabilities } = createPorts(fakeApi(browser).api);
    for (const [tool, args, invalidProperty] of invalid) {
      assert.throws(() => capabilities.validateCall(tool, args), { message: `Invalid ${invalidProperty}.` });
    }
  }
});

test('both network profiles accept request lookup and HAR actions with action-specific fields', () => {
  for (const [browser, createPorts] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { api } = fakeApi(browser);
    const { validateCall } = createPorts(api).capabilities;
    const get = { tabId: 7, action: 'get', requestId: '12345678-1234-4234-9234-123456789012' };
    assert.deepEqual(validateCall('browser_network', get), get);
    assert.throws(() => validateCall('browser_network', { ...get, detail: true }), /does not apply/);
    assert.throws(() => validateCall('browser_network', { tabId: 7, action: 'get' }), /requires "requestId"/);
    assert.throws(
      () => validateCall('browser_network', { tabId: 7, action: 'har', output: 'inline' }),
      /requires artifact/,
    );
  }
});

test('Firefox network routing omits synthetic fulfillment and status fields', () => {
  const chrome = createChromePorts(fakeApi('chrome').api).capabilities;
  const firefox = createFirefoxPorts(fakeApi('firefox').api).capabilities;
  const route = { url: 'https://fixture.test/*', action: 'fulfill', response: { status: 201, body: '' } };
  const input = { tabId: 7, action: 'route', route };
  assert.deepEqual(chrome.validateCall('browser_network', input), input);
  assert.throws(() => firefox.validateCall('browser_network', input));
  assert.throws(
    () => firefox.validateCall('browser_network', { ...input, route: { ...route, action: 'replaceBody' } }),
    /unavailable/,
  );
  const replacement = { ...input, route: { ...route, action: 'replaceBody', response: { body: 'ok' } } };
  assert.deepEqual(firefox.validateCall('browser_network', replacement), replacement);
  const schema = firefox.tools().find(({ name }) => name === 'browser_network').inputSchema.properties.route.properties;
  assert.deepEqual(schema.action.enum, ['block', 'replaceBody']);
  assert.ok(!Object.hasOwn(schema.response.properties, 'statusText'));
});

test('routing validates body sources and HTTP headers before installing a rule', () => {
  const { validateCall } = createChromePorts(fakeApi('chrome').api).capabilities;
  const url = 'https://fixture.test/*';
  const validate = (route) => validateCall('browser_network', { tabId: 7, action: 'route', route: { url, ...route } });
  assert.throws(() => validate({ action: 'block', response: {} }), /takes no response/);
  assert.throws(() => validate({ action: 'fulfill' }), /require a response/);
  assert.throws(() => validate({ action: 'fulfill', response: { body: '', base64Body: 'eA==' } }), /body source/);
  assert.throws(() => validate({ action: 'replaceBody', response: {} }), /body source/);
  assert.throws(() => validate({ action: 'replaceBody', response: { body: '', statusText: 'OK' } }), /preserves/);
  for (const headers of [[{ name: 'invalid header', value: '' }], [{ name: 'X-List', value: 'first\r\nsecond' }]]) {
    assert.throws(() => validate({ action: 'fulfill', response: { headers } }), /Invalid HTTP/);
  }
  assert.throws(() => validate({ action: 'fulfill', response: { statusText: 'OK\x7f' } }), /Invalid HTTP/);
  assert.equal(
    validate({ action: 'fulfill', response: { headers: [{ name: 'X-List', value: 'first\tsecond' }] } }).action,
    'route',
  );
});

test('only Chrome exposes logpoint actions and the matching adapter', () => {
  const chrome = createChromePorts(fakeApi('chrome').api);
  const firefox = createFirefoxPorts(fakeApi('firefox').api);
  const input = {
    tabId: 7,
    action: 'setLogpoint',
    logpoint: { url: 'https://fixture.test/script.js', line: 1, message: 'log' },
  };
  assert.deepEqual(chrome.capabilities.validateCall('browser_console', input), input);
  assert.equal(typeof chrome.devtools.openLogpoints, 'function');
  const description = chrome.capabilities.tools().find(({ name }) => name === 'browser_console').description;
  assert.match(description, /page can imitate or suppress logpoint messages/i);
  assert.throws(() => firefox.capabilities.validateCall('browser_console', input));
  assert.equal(firefox.devtools.openLogpoints, undefined);
});

test('Chrome emulation accepts fractional settings only where the schema allows them', () => {
  const chrome = createChromePorts(fakeApi('chrome').api);
  const firefox = createFirefoxPorts(fakeApi('firefox').api);
  const call = {
    tabId: 7,
    action: 'set',
    viewport: { width: 390, height: 844, deviceScaleFactor: 1.5 },
    cpuSlowdown: 2.5,
  };
  assert.deepEqual(chrome.capabilities.validateCall('browser_emulate', call), call);
  assert.equal(typeof chrome.emulation.open, 'function');
  assert.throws(() => chrome.capabilities.validateCall('browser_emulate', { tabId: 7, action: 'set' }), /at least one/);
  assert.throws(
    () => chrome.capabilities.validateCall('browser_emulate', { ...call, action: 'status' }),
    /does not apply/,
  );
  assert.throws(() => firefox.capabilities.validateCall('browser_emulate', call), /unavailable/);
  assert.equal(firefox.emulation, undefined);
});

test('both storage profiles validate action fields and provide exact-document storage', () => {
  for (const [browser, build] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { capabilities, siteStorage } = build(fakeApi(browser).api);
    assert.equal(typeof siteStorage, 'function');
    const entry = { tabId: 7, area: 'local', action: 'set', key: '', value: '' };
    assert.deepEqual(capabilities.validateCall('browser_storage', entry), entry);
    assert.throws(() => capabilities.validateCall('browser_storage', { ...entry, action: 'clear' }), /does not apply/);
    assert.throws(
      () => capabilities.validateCall('browser_storage', { tabId: 7, area: 'cookies', action: 'get' }),
      /cookie name or cookie ID/,
    );
    assert.throws(
      () => capabilities.validateCall('browser_storage', { tabId: 7, area: 'indexedDB', action: 'list', store: 'x' }),
      /Choose a database/,
    );
  }
});

test('storage accepts exact cookie identities and checks IndexedDB key and index arguments', () => {
  const { validateCall } = createFirefoxPorts(fakeApi('firefox').api).capabilities;
  const call = (action, area, fields) => validateCall('browser_storage', { tabId: 7, area, action, ...fields });
  const cookieId = '12345678-1234-4234-9234-123456789012';
  assert.equal(call('get', 'cookies', { cookieId }).cookieId, cookieId);
  assert.throws(() => call('delete', 'cookies', { key: 'theme', cookieId }), /one cookie/);
  assert.throws(() => call('list', 'indexedDB', { database: 'db', index: 'by-date' }), /store for an index/);
  const target = { database: 'db', store: 'store' };
  assert.throws(() => call('get', 'indexedDB', { ...target, idbKey: 'true' }), /JSON strings, numbers or arrays/);
  assert.equal(call('get', 'indexedDB', { ...target, idbKey: '[1,"id"]' }).idbKey, '[1,"id"]');
  assert.equal(call('set', 'indexedDB', { ...target, json: '{"id":1}' }).json, '{"id":1}');
});

test('both platforms expose vitals and traces while Chrome supplies an engine recorder', () => {
  for (const [browser, build] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const ports = build(fakeApi(browser).api);
    assert.equal(typeof ports.performance.metrics, 'function');
    assert.equal(typeof ports.performance.open, 'function');
    assert.equal(Boolean(ports.engineTrace), browser === 'chrome');
    const input = { tabId: 7, vitals: true };
    assert.deepEqual(ports.capabilities.validateCall('browser_page_metrics', input), input);
    assert.throws(
      () => ports.capabilities.validateCall('browser_diagnostics', { tabId: 7, action: 'stopTrace' }),
      /requires "traceId"/,
    );
  }
});

test('only Chrome exposes virtual WebAuthn devices and creation-only capabilities', () => {
  const chrome = createChromePorts(fakeApi('chrome').api);
  const firefox = createFirefoxPorts(fakeApi('firefox').api);
  const input = { tabId: 7, action: 'create', options: { transport: 'internal', residentKey: true } };
  assert.deepEqual(chrome.capabilities.validateCall('browser_webauthn', input), input);
  assert.throws(() => firefox.capabilities.validateCall('browser_webauthn', input), /unavailable/);
  assert.equal(typeof chrome.authenticators.open, 'function');
  assert.equal(firefox.authenticators, undefined);
  const authenticatorId = '12345678-1234-4234-9234-123456789012';
  assert.throws(
    () => chrome.capabilities.validateCall('browser_webauthn', { ...input, action: 'configure', authenticatorId }),
    /creating/,
  );
});

test('both profiles expose page check and recording actions on the shortcode service', () => {
  for (const [browser, build] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { capabilities } = build(fakeApi(browser).api);
    const check = { action: 'create_check', tabId: 7, name: 'Ready', phrase: 'Report ready', minutes: 60 };
    assert.deepEqual(capabilities.validateCall('browser_shortcuts', check), check);
    assert.throws(() => capabilities.validateCall('browser_shortcuts', { ...check, minutes: -1 }), /Invalid minutes/);
    assert.deepEqual(capabilities.validateCall('browser_shortcuts', { action: 'record_status' }), {
      action: 'record_status',
    });
    assert.throws(
      () => capabilities.validateCall('browser_shortcuts', { action: 'record_discard', tabId: 7 }),
      /requires/,
    );
  }
});

test('both platform libraries validate search argument combinations and inverted history intervals', () => {
  for (const [browser, build] of [
    ['chrome', createChromePorts],
    ['firefox', createFirefoxPorts],
  ]) {
    const { capabilities, library } = build(fakeApi(browser).api);
    assert.equal(typeof library.search, 'function');
    const history = { action: 'search_history', query: '', startTime: 0, endTime: 100, offset: 0 };
    assert.deepEqual(capabilities.validateCall('browser_history', history), history);
    assert.throws(() => capabilities.validateCall('browser_history', { ...history, startTime: 101 }), /after end/);
    assert.throws(
      () => capabilities.validateCall('browser_history', { ...history, action: 'search_bookmarks' }),
      /does not apply/,
    );
    assert.throws(() => capabilities.validateCall('browser_history', { ...history, tabId: 7 }), /does not apply/);
  }
});

test('service worker console discovery matches the Chrome observer', () => {
  const chrome = createChromePorts(fakeApi('chrome').api);
  const firefox = createFirefoxPorts(fakeApi('firefox').api);
  const request = { tabId: 7, source: 'service_worker' };
  const page = { ...request, source: 'page' };
  assert.equal(typeof chrome.devtools.startWorkerLog, 'function');
  assert.deepEqual(chrome.capabilities.validateCall('browser_console', request), request);
  assert.equal(firefox.devtools.startWorkerLog, undefined);
  assert.throws(() => firefox.capabilities.validateCall('browser_console', request), /Invalid source/);
  assert.throws(
    () => firefox.capabilities.validateCall('browser_console', { ...request, source: 'all' }),
    /Invalid source/,
  );
  for (const { capabilities } of [chrome, firefox]) {
    assert.deepEqual(capabilities.validateCall('browser_console', page), page);
  }
});

function cursorPorts(browser, build) {
  const origin = 'https://fixture.test';
  const tabId = 7;
  const frame = { frameId: 0, documentId: 'doc', url: origin + '/', documentLifecycle: 'active' };
  const handlers = new Map();
  const { api } = fakeApi(browser, (event, handler) => handlers.set(event, handler));
  api.webNavigation.getAllFrames = async () => [frame];
  api.scripting = { executeScript: async () => [] };
  api.runtime.onMessage.removeListener = () => {};
  if (browser === 'chrome') {
    Object.assign(api.debugger, { attach: async () => {}, detach: async () => {}, sendCommand: async () => ({}) });
    api.debugger.onEvent.removeListener = () => {};
    api.debugger.onDetach.removeListener = () => {};
  } else {
    api.webRequest = Object.fromEntries(
      [
        'onBeforeRequest',
        'onBeforeSendHeaders',
        'onHeadersReceived',
        'onBeforeRedirect',
        'onCompleted',
        'onErrorOccurred',
      ].map((key) => [key, { addListener() {}, removeListener() {} }]),
    );
  }
  return { port: build(api).devtools, scope: { tabId, origin, documentId: frame.documentId }, handlers };
}

test('both browser adapters continue cursor reads after the last delivered console entry', async () => {
  for (const [browser, build] of browsers) {
    const { port, scope, handlers } = cursorPorts(browser, build);
    await port.startLog(scope);
    const id = { tabId: scope.tabId };
    const debug = handlers.get('debugger.onEvent');
    debug?.(id, 'Runtime.executionContextCreated', {
      context: { id: 1, origin: scope.origin, auxData: { isDefault: true } },
    });
    for (const [timestamp, text] of ['first', 'second', 'third'].entries()) {
      debug?.(id, 'Runtime.consoleAPICalled', {
        type: 'log',
        timestamp,
        executionContextId: 1,
        args: [{ value: text }],
      });
      handlers.get('runtime.onMessage')?.(
        { type: 'ainsep-console-entry', entry: { text, level: 'log' } },
        {
          tab: { id: scope.tabId },
          id: 'fixture',
          frameId: 0,
          url: scope.origin,
        },
      );
    }
    const query = { cursor: true, kind: 'console', origin: scope.origin, limit: 2 };
    const recent = await port.readLog(scope.tabId, query);
    assert.equal(recent.nextSequence, 3, browser);
    const read = (after) => port.readLog(scope.tabId, { ...query, after });
    const first = await read(0);
    assert.deepEqual(
      first.entries.map(({ text }) => text),
      ['first', 'second'],
      browser,
    );
    assert.equal(first.nextSequence, 2, browser);
    assert.deepEqual(
      (await read(first.nextSequence)).entries.map(({ text }) => text),
      ['third'],
      browser,
    );
    await port.stopLog(scope.tabId);
  }
});
