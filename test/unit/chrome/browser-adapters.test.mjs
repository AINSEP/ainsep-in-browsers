import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromePorts } from '../../../src/chrome/ports.js';
import { permissionOrigin, safeUrl, webUrl } from '../../../src/core/urls.js';
import { acquireDebugger, withDebugger } from '../../../src/chrome/debugger-lease.js';
import { collectDiagnostics } from '../../../src/chrome/diagnostics.js';
import { createChromeExports } from '../../../src/chrome/exports.js';

const origin = 'https://fixture.test';
const tabId = 7;
const scope = { tabId, origin, documentId: 'doc' };

test('site display and permission scope exclude credentials, extension stores and private URL components', () => {
  const page = webUrl('https://fixture.test:1234/path?token=private#private');
  assert.equal(permissionOrigin(page), 'https://fixture.test/*');
  assert.equal(safeUrl(page.href), 'https://fixture.test:1234/path');
  assert.equal(safeUrl(`http://fixture.test/${'a'.repeat(400)}`).length, 300);
  for (const blocked of [
    'not a URL', 'file:///tmp/fixture', 'https://user@fixture.test', 'https://:secret@fixture.test',
    'https://chromewebstore.google.com/detail/fixture', 'https://chrome.google.com/webstore/detail/fixture',
    'https://addons.mozilla.org/en-US/firefox/addon/fixture/',
  ]) {
    assert.equal(webUrl(blocked), null, blocked);
    assert.equal(safeUrl(blocked), '', blocked);
  }
  assert.ok(webUrl('https://chrome.google.com/other'));
});

test('Chrome adapter uses explicit window, tab and site targets', async () => {
  const url = origin + '/report';
  const activeTab = { id: tabId, url };
  const frames = [{ frameId: 0, documentId: scope.documentId, url }];
  const ports = createChromePorts({
    tabs: {
      get: async (id) => ({ id }),
      query: async (query) => {
        if (!query.active) return [activeTab, { id: tabId + 1 }];
        assert.deepEqual(query, query.windowId ? { active: true, windowId: 3 } : { active: true, lastFocusedWindow: true });
        return query.windowId ? [activeTab] : [];
      },
      update: async (id, update) => { assert.deepEqual([id, update], [tabId, { url }]); return activeTab; },
      create: async (update) => { assert.deepEqual(update, { url, active: false, windowId: undefined }); return activeTab; },
      remove: async (id) => assert.equal(id, tabId),
    },
    webNavigation: { getAllFrames: async (request) => { assert.deepEqual(request, { tabId }); return frames; } },
    permissions: { contains: async (request) => { assert.deepEqual(request, { origins: [origin + '/*'] }); return true; } },
  });
  const { browser, capture, diagnostics, files } = ports;
  assert.deepEqual(await browser.tab(tabId), { id: tabId });
  assert.equal(await browser.activeTab(3), activeTab);
  assert.equal(await browser.activeTab(), undefined);
  assert.deepEqual(await browser.openTabs(), [activeTab, { id: tabId + 1 }], 'every window counts');
  assert.equal(await browser.hasAccess(new URL(url)), true);
  assert.equal(await browser.navigate(tabId, url), activeTab);
  assert.equal(await browser.openBackgroundTab(url), activeTab);
  await browser.closeTab(tabId);
  assert.equal(await browser.frames(tabId), frames);
  assert.equal(typeof capture.open, 'function');
  assert.equal(typeof diagnostics, 'function');
  assert.equal(typeof files.exportPdf, 'function');
  const signal = AbortSignal.abort(new Error('scope revoked'));
  await assert.rejects(capture.screenshot({ ...scope, signal }), /scope revoked/);
  await assert.rejects(capture.open({ ...scope, signal }), /scope revoked/);
});

test('Chrome adapter discards stale probe replies and preserves a named page error', async () => {
  const replies = [[], [{ documentId: 'replaced', result: { title: 'Ignored' } }],
    [{ documentId: scope.documentId }], [{ documentId: scope.documentId, result: { error: 'Page is not ready.' } }],
    [{ documentId: scope.documentId, result: { width: 42 } }], [{ documentId: scope.documentId, result: { visible: true } }]];
  const calls = [];
  const ports = createChromePorts({ scripting: { executeScript: async (request) => {
    calls.push(request);
    return replies.shift();
  } } });
  const { browser, recording } = ports;
  const read = () => browser.runInPage(tabId, scope.documentId, { kind: 'snapshot', origin });
  for (let index = 0; index < 3; index++) await assert.rejects(read, /page changed/);
  await assert.rejects(read, { name: 'PageOperationError', message: 'Page is not ready.' });
  assert.deepEqual(await browser.frameGeometry(tabId, scope.documentId, { origin }), { width: 42 });
  assert.deepEqual(await recording.observePointer(tabId, scope.documentId, { origin }), { visible: true });
  assert.equal(new Set(calls.map(({ func }) => func)).size, 3);
  for (const { target, args } of calls) {
    assert.deepEqual(target, { tabId, documentIds: [scope.documentId] });
    assert.equal(args[0].origin, origin);
  }
});

function eventSource() {
  const subscribers = new Set();
  return {
    addListener: (listener) => subscribers.add(listener),
    removeListener: (listener) => subscribers.delete(listener),
    emit: (...args) => subscribers.forEach((listener) => listener(...args)),
    size: () => subscribers.size,
  };
}

function fakeDebugger({ sendCommand, frames = () => [{ frameId: 0, url: origin, documentId: 'doc', documentLifecycle: 'active' }] } = {}) {
  const onEvent = eventSource();
  const onDetach = eventSource();
  const onCommitted = eventSource();
  const calls = [];
  const api = {
    webNavigation: { onCommitted, getAllFrames: async () => frames() },
    debugger: {
      onEvent, onDetach,
      attach: async (target) => { calls.push(['attach', target]); },
      detach: async (target) => { calls.push(['detach', target]); },
      sendCommand: async (target, method, params) => {
        calls.push([method, target, params]);
        return sendCommand?.(method, { target, onEvent, onDetach, onCommitted });
      },
    },
  };
  return { api, calls };
}

test('Chrome debugger operations hold an exclusive lease on their exact tab', async () => {
  const { api, calls } = fakeDebugger();
  const lease = await acquireDebugger(api, scope);
  await assert.rejects(acquireDebugger(api, scope), /current Chrome debugger activity/);
  await withDebugger(api, { tabId: 8 }, ({ send }) => send('Page.getFrameTree'));
  await Promise.all([lease.close(), lease.close()]);
  await withDebugger(api, scope, ({ send }) => send('Page.getFrameTree'));
  assert.deepEqual(calls.filter(([method]) => method === 'attach' || method === 'detach')
    .map(([method, target]) => [method, target.tabId]), [
    ['attach', 7], ['attach', 8], ['detach', 8], ['detach', 7], ['attach', 7], ['detach', 7],
  ]);
});

test('aborting a lease detaches Chrome while a command is pending', async () => {
  let detach;
  const pending = new Promise((resolve) => { detach = resolve; });
  const api = { debugger: {
    attach: async () => {},
    detach: async () => { detach(); },
    sendCommand: async () => { await pending; throw new Error('Chrome detached'); },
  } };
  const abort = new AbortController();
  const lease = await acquireDebugger(api, { ...scope, signal: abort.signal });
  const command = lease.send('Page.getFrameTree');
  abort.abort();
  await assert.rejects(command, /Chrome detached/);
  await lease.close();
  await withDebugger(api, scope, async () => {});
});

test('lease cancellation runs a registered input cleanup before detaching', async () => {
  const { api, calls } = fakeDebugger();
  const abort = new AbortController();
  const lease = await acquireDebugger(api, {
    ...scope, signal: abort.signal,
    cleanup: ({ send }) => send('Input.cancelDragging'),
  });
  abort.abort();
  await lease.close();
  assert.deepEqual(calls.map(([method]) => method), ['attach', 'Input.cancelDragging', 'detach']);
});

test('diagnostics and PDF fail while an exclusive lease holds the debugger', async () => {
  const { api, calls } = fakeDebugger();
  const ports = createChromePorts(api);
  const exclusive = await acquireDebugger(api, scope);
  await assert.rejects(ports.diagnostics(scope), /current Chrome debugger activity/);
  await assert.rejects(ports.files.exportPdf(scope), /current Chrome debugger activity/);
  assert.deepEqual(calls.map(([method]) => method), ['attach']);
  await exclusive.close();
});

test('diagnostics and PDF share the debugger with a dialog watch', async (t) => {
  const { api, calls } = fakeDebugger({ sendCommand: (method) => method === 'Page.getFrameTree'
    ? { frameTree: { frame: { id: 'main', url: origin } } } : {} });
  const ports = createChromePorts(api);
  const dialogs = ports.dialogs(() => {});
  t.after(() => dialogs.stop(tabId));
  await dialogs.watch({ ...scope, check: async () => {} });
  const sample = await ports.diagnostics({ ...scope, durationMs: 250 });
  assert.equal(sample.network.requests, 0, 'diagnostics run as an operation beside the watch');
  await assert.rejects(ports.files.exportPdf(scope), /printable PDF stream/, 'PDF export reaches Chrome beside the watch');
  const methods = calls.map(([method]) => method);
  assert.deepEqual(methods.slice(0, 3), ['attach', 'Page.enable', 'Page.getFrameTree']);
  assert.deepEqual(methods.slice(3, 5), ['Runtime.enable', 'Network.enable'], 'enable the domains used by diagnostics');
  assert.equal(methods.includes('detach'), false, 'the watch keeps the session attached');
  assert.equal(dialogs.status(tabId).watching, true);
});

test('diagnostics expose bounded same-origin metadata without reading or returning page payloads', async () => {
  const secret = 'fixture-private-token';
  const foreign = 'https://third-party.test';
  const { api, calls } = fakeDebugger({ sendCommand(method, { target, onEvent }) {
    if (method === 'Page.getFrameTree') return { frameTree: {
      frame: { id: 'main', loaderId: 'loader', url: origin },
      childFrames: [
        { frame: { id: 'other', loaderId: 'loader-other', url: foreign } },
        { frame: { id: 'same', loaderId: 'same-loader', url: origin } },
      ],
    } };
    const emit = (name, payload) => onEvent.emit(target, name, payload);
    if (method === 'Runtime.enable') {
      emit('Runtime.executionContextCreated', { context: { id: 1, origin, auxData: { frameId: 'main', isDefault: true } } });
      emit('Runtime.executionContextCreated', { context: { id: 2, origin: foreign, auxData: { frameId: 'other', isDefault: true } } });
      emit('Runtime.executionContextCreated', { context: { id: 3, origin, auxData: { frameId: 'unknown', isDefault: true } } });
      emit('Runtime.consoleAPICalled', { type: 'error', timestamp: Date.now(), executionContextId: 3 });
      emit('Runtime.consoleAPICalled', { type: 'warning', timestamp: Date.now(), executionContextId: 1, args: [{ value: secret }] });
      emit('Runtime.consoleAPICalled', { type: 'error', timestamp: Date.now(), executionContextId: 2, args: [{ value: secret }] });
      emit('Runtime.consoleAPICalled', { type: 'info', timestamp: 1, executionContextId: 1 });
      emit('Runtime.consoleAPICalled', { type: 'info', timestamp: NaN, executionContextId: 1 });
      emit('Runtime.exceptionThrown', { timestamp: Date.now(), exceptionDetails: { executionContextId: 2 } });
      emit('Runtime.exceptionThrown', { timestamp: Date.now() });
      emit('Runtime.exceptionThrown', { timestamp: Date.now(), exceptionDetails: { executionContextId: 1, text: secret } });
      emit('Runtime.executionContextCreated', { context: { id: 4, origin, auxData: { frameId: 'same', isDefault: true } } });
      emit('Runtime.exceptionThrown', { timestamp: Date.now(), exceptionDetails: { executionContextId: 4 } });
      emit('Runtime.executionContextDestroyed', { executionContextId: 1 });
      emit('Runtime.consoleAPICalled', { type: 'error', timestamp: Date.now(), executionContextId: 1 });
      emit('Runtime.executionContextCreated', { context: { id: 1, origin, auxData: { frameId: 'main', isDefault: true } } });
      emit('Runtime.executionContextsCleared');
      emit('Runtime.consoleAPICalled', { type: 'error', timestamp: Date.now(), executionContextId: 1 });
    }
    if (method === 'Network.enable') {
      const request = (id, site = origin, loaderId = 'loader') => ({
        requestId: id, frameId: 'main', loaderId, request: { method: 'GET', url: `${site}/${secret}`, headers: { Authorization: secret }, postData: secret }, type: 'Fetch',
      });
      emit('Network.requestWillBeSent', request('error'));
      emit('Network.responseReceived', { requestId: 'error', response: { url: origin + '/error', status: 404, headers: { 'Set-Cookie': secret } } });
      emit('Network.loadingFinished', { requestId: 'error' });
      emit('Network.requestWillBeSent', request('failure'));
      emit('Network.loadingFailed', { requestId: 'failure', errorText: secret });
      emit('Network.requestWillBeSent', request('redirect'));
      emit('Network.requestWillBeSent', { ...request('redirect', foreign), redirectResponse: { url: origin + '/redirect', status: 302 } });
      emit('Network.responseReceived', { requestId: 'redirect', response: { url: foreign, status: 500 } });
      emit('Network.requestWillBeSent', request('other-loader', origin, 'unexpected'));
      emit('Network.requestWillBeSent', request('other-origin', foreign));
    }
    return {};
  } });

  const result = await createChromePorts(api).diagnostics({ ...scope, durationMs: 250 });
  assert.deepEqual(result.console, { levels: { warning: 1 }, uncaughtExceptions: 2 },
    'count only events from live same-origin contexts during the diagnostic sample');
  assert.deepEqual(result.network, {
    requests: 3, redirects: 1, httpErrors: 1, methods: { GET: 3 }, resourceTypes: { Fetch: 3 },
    responseClasses: { '4xx': 1, '3xx': 1 }, failures: { network: 1 }, pending: 0,
  });
  assert.equal(result.truncated, false);
  assert.equal(Object.hasOwn(result, 'detail'), false);
  assert.doesNotMatch(JSON.stringify(result), /fixture-private-token|fixture.test|third-party.test|Authorization|Set-Cookie/);
  assert.equal(api.debugger.onEvent.size(), 0);
  assert.equal(api.debugger.onDetach.size(), 0);
  assert.equal(api.webNavigation.onCommitted.size(), 0);
  assert.deepEqual(calls.at(-1), ['detach', { tabId }]);
});

test('detailed diagnostics report timing and bounded metadata for the shared main document', async () => {
  const foreign = 'https://third-party.test';
  const secret = 'fixture-private-token';
  const { api } = fakeDebugger({ sendCommand(method, { target, onEvent }) {
    if (method === 'Page.getFrameTree') return { frameTree: {
      frame: { id: 'main', loaderId: 'loader', url: origin },
      childFrames: [{ frame: { id: 'child', loaderId: 'loader-child', url: origin } }],
    } };
    const emit = (name, payload) => onEvent.emit(target, name, payload);
    if (method === 'Runtime.enable') {
      for (const [id, frameId] of [[1, 'main'], [2, 'child']]) {
        emit('Runtime.executionContextCreated', { context: { id, origin, auxData: { frameId, isDefault: true } } });
      }
      const log = (type, executionContextId, { url, lineNumber }) => ({
        type, executionContextId, timestamp: Date.now(), args: [{ value: secret }],
        stackTrace: { callFrames: [{ url, lineNumber, columnNumber: 0, functionName: secret }] },
      });
      emit('Runtime.consoleAPICalled', log('warning', 1, { url: `${origin}/${secret}`, lineNumber: 7 }));
      emit('Runtime.consoleAPICalled', log('log', 2, { url: `${origin}/${secret}`, lineNumber: 10 }));
      emit('Runtime.consoleAPICalled', log(secret, 1, { url: `${foreign}/${secret}`, lineNumber: 11 }));
      emit('Runtime.exceptionThrown', { timestamp: Date.now(), exceptionDetails: {
        executionContextId: 1, text: secret, url: `${origin}/${secret}`, lineNumber: 8, columnNumber: -1,
      } });
    }
    if (method === 'Network.enable') {
      const start = (requestId, overrides = {}) => emit('Network.requestWillBeSent', {
        requestId, frameId: 'main', loaderId: 'loader', type: 'Fetch', timestamp: 20,
        request: { url: `${origin}/${secret}?key=${secret}`, method: 'GET', postData: secret }, ...overrides,
      });
      start('error');
      emit('Network.responseReceived', { requestId: 'error', response: { url: origin, status: 404, headers: { 'Set-Cookie': secret } } });
      emit('Network.loadingFinished', { requestId: 'error', timestamp: 20.125 });
      start('child', { frameId: 'child', loaderId: 'loader-child' });
      start('redirect');
      start('redirect', { timestamp: 20.25, request: { url: `${foreign}/${secret}` }, redirectResponse: { url: origin, status: 302 } });
      emit('Network.responseReceived', { requestId: 'redirect', response: { url: foreign, status: 500 } });
      start('failure', { request: { url: origin, method: secret }, type: secret });
      emit('Network.loadingFailed', { requestId: 'failure', timestamp: 20.5, errorText: secret });
      start('pending');
    }
    return {};
  } });

  const { console, network, detail } = await collectDiagnostics(api, { ...scope, durationMs: 250, detail: true });
  assert.deepEqual(console, { levels: { warning: 1, log: 1, other: 1 }, uncaughtExceptions: 1 });
  assert.equal(network.requests, 5);
  assert.equal(detail.truncated, false);
  const consoleSources = detail.console.map(({ elapsedMs, ...source }) => {
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0, 'console elapsed time is a nonnegative integer');
    return source;
  });
  assert.deepEqual(consoleSources, [
    { level: 'warning', line: 7, column: 0 }, { level: 'other' }, { level: 'error', line: 8 },
  ], 'console metadata retains only the expected source fields and levels');
  assert.deepEqual(detail.network, [
    { method: 'GET', resourceType: 'Fetch', outcome: 'finished', status: 404, elapsedMs: 125 },
    { method: 'GET', resourceType: 'Fetch', outcome: 'redirected', status: 302, elapsedMs: 250 },
    { method: 'OTHER', resourceType: 'Other', outcome: 'failed', elapsedMs: 500 },
    { method: 'GET', resourceType: 'Fetch', outcome: 'pending' },
  ]);
  assert.doesNotMatch(JSON.stringify(detail), /fixture-private-token|fixture.test|third-party.test|Set-Cookie|requestId/);
});

test('detailed diagnostics cap each event list without lowering summary totals', async () => {
  const { api } = fakeDebugger({ sendCommand(method, { target, onEvent }) {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'loader', url: origin } } };
    if (method === 'Runtime.enable') {
      onEvent.emit(target, 'Runtime.executionContextCreated', { context: { id: 1, origin, auxData: { frameId: 'main', isDefault: true } } });
      for (let index = 0; index < 25; index++) {
        onEvent.emit(target, 'Runtime.consoleAPICalled', { executionContextId: 1, type: 'info', timestamp: Date.now() });
      }
    }
    if (method === 'Network.enable') {
      for (let index = 0; index < 25; index++) {
        onEvent.emit(target, 'Network.requestWillBeSent', {
          requestId: String(index), frameId: 'main', loaderId: 'loader', type: 'Document', request: { method: 'GET', url: origin },
        });
      }
    }
    return {};
  } });
  const result = await collectDiagnostics(api, { ...scope, durationMs: 250, detail: true });
  assert.equal(result.console.levels.info, 25);
  assert.equal(result.network.requests, 25);
  assert.equal(result.detail.console.length, 24);
  assert.equal(result.detail.network.length, 24);
  assert.equal(result.detail.truncated, true);
  assert.equal(result.truncated, false);
});

test('diagnostics discard a sample after the top document changes', async () => {
  let documentId = 'doc';
  const { api, calls } = fakeDebugger({
    frames: () => [{ frameId: 0, url: origin, documentId, documentLifecycle: 'active' }],
    sendCommand(method) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'loader', url: origin } } };
      if (method === 'Network.enable') documentId = 'new-document';
      return {};
    },
  });
  await assert.rejects(collectDiagnostics(api, { ...scope, durationMs: 250, detail: true }), /shared page changed/);
  assert.equal(api.debugger.onEvent.size(), 0);
  assert.deepEqual(calls.at(-1), ['detach', { tabId }]);
});

test('diagnostics detect a document replacement that clears before the next scope check', async () => {
  const { api, calls } = fakeDebugger({ sendCommand(method, { onCommitted, onEvent, target }) {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'loader', url: origin } } };
    if (method === 'Network.enable') {
      onCommitted.emit({ tabId: tabId + 1, frameId: 0, documentId: 'unshared-document' });
      onCommitted.emit({ tabId, frameId: 0, documentId: 'other-document' });
      onCommitted.emit({ tabId, frameId: 0, documentId: scope.documentId });
      onEvent.emit(target, 'Runtime.executionContextsCleared');
    }
    return {};
  } });
  await assert.rejects(collectDiagnostics(api, { ...scope, durationMs: 250 }), /shared page changed/);
  assert.equal(api.webNavigation.onCommitted.size(), 0);
  assert.deepEqual(calls.at(-1), ['detach', { tabId }]);
});

test('diagnostics reject absent and foreign debugger frame trees before enabling domains', async () => {
  for (const frameTree of [undefined, { frame: { id: 'main', url: 'https://foreign.test' } }]) {
    const { api, calls } = fakeDebugger({ sendCommand: () => ({ frameTree }) });
    await assert.rejects(
      collectDiagnostics(api, scope),
      /shared tab changed before diagnostics started/,
      'the debugger tree must include a shared frame',
    );
    assert.deepEqual(
      calls.map(([method]) => method),
      ['attach', 'Page.getFrameTree', 'detach'],
      'the debugger is released before any data collection',
    );
  }
});

function emitDiagnosticRequests(emit) {
  const request = {
    frameId: 'main', loaderId: 'loader', type: 'Fetch', request: { method: 'GET', url: origin }, timestamp: 10,
  };
  const start = (requestId, extra) => emit('Network.requestWillBeSent', { requestId, ...request, ...extra });
  const response = (requestId, status) => emit('Network.responseReceived', { requestId, response: { url: origin, status } });
  start('unknown-frame', { frameId: 'unshared' });
  start('missing-url', { request: undefined });
  emit('Network.loadingFailed', { requestId: 'unknown-frame' });
  for (const [requestId, extra] of [
    ['cancel', { canceled: true }],
    ['cors', { corsErrorStatus: { corsError: 'Fixture' } }],
    ['blocked', { blockedReason: 'other' }],
  ]) {
    start(requestId);
    emit('Network.loadingFailed', { requestId, ...extra, timestamp: 9 });
  }
  for (const status of [99, 600, 200.5, 200]) {
    start(String(status));
    response(String(status), status);
    response(String(status), 404);
    emit('Network.loadingFinished', { requestId: String(status), timestamp: 10.125 });
  }
  start('redirect');
  start('redirect');
  start('redirect', { redirectResponse: { url: 'https://foreign.test', status: 302 }, timestamp: 999 });
  emit('Network.loadingFinished', { requestId: 'redirect' });
}

test('diagnostics classify bounded events and disregard irrelevant and unshared debugger events', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  const { api } = fakeDebugger({ sendCommand(method, { target, onEvent, onCommitted }) {
    const emit = (name, details) => onEvent.emit(target, name, details);
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: origin, loaderId: 'loader' } } };
    if (method === 'Runtime.enable') {
      const context = { id: 1, origin, auxData: { frameId: 'main', isDefault: true } };
      const event = { type: 'info', timestamp: Date.now(), executionContextId: 1, stackTrace: {} };
      emit('Runtime.executionContextCreated');
      emit('Runtime.executionContextCreated', { context: { id: 2 } });
      emit('Runtime.executionContextCreated', { context: { ...context, origin: 'https://foreign.test' } });
      emit('Runtime.consoleAPICalled', event);
      emit('Runtime.executionContextCreated', { context });
      onEvent.emit({ tabId: tabId + 1 }, 'Runtime.consoleAPICalled', event);
      onEvent.emit({ tabId, sessionId: 'child' }, 'Runtime.consoleAPICalled', event);
      emit('Runtime.exceptionThrown', { timestamp: 1, exceptionDetails: { executionContextId: 1 } });
      emit('Runtime.consoleAPICalled', event);
    }
    if (method === 'Network.enable') {
      onCommitted.emit({ tabId, frameId: 1, documentId: 'foreign' });
      emitDiagnosticRequests(emit);
      emit('Debugger.unrelated');
      for (let index = 0; index < 2_001; index++) emit('Runtime.executionContextsCleared');
      emit('Network.requestWillBeSent', { requestId: 'after-limit', frameId: 'main', loaderId: 'loader', request: { url: origin } });
    }
  } });
  const collecting = collectDiagnostics(api, { ...scope, durationMs: 10, detail: true });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(200);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(50);
  const result = await collecting;
  assert.equal(result.sampledMilliseconds, 250, 'the sampling delay is clamped to 250 ms');
  assert.equal(result.truncated, true, 'the event limit flags truncation');
  assert.deepEqual(result.console, { levels: { info: 1 }, uncaughtExceptions: 0 }, 'only the shared context counts');
  assert.deepEqual(result.network.failures, { canceled: 1, cors: 1, blocked: 1 }, 'only tracked failures are classified');
  assert.deepEqual(result.network.responseClasses, { '2xx': 1 }, 'ignore invalid, duplicate and foreign responses');
  assert.equal(result.network.requests, 10, 'only shared requests before the limit count');
  assert.equal(result.detail.network[0].elapsedMs, undefined, 'negative durations are omitted');
  assert.equal(result.detail.network.at(-2).elapsedMs, 60_000, 'long durations are capped');
});

test('diagnostics release all listeners when a live sample is detached', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const abort = new AbortController();
  const { api } = fakeDebugger({ sendCommand: (method) => method === 'Page.getFrameTree'
    ? { frameTree: { frame: { id: 'main', url: origin } } } : {} });
  const collecting = collectDiagnostics(api, { ...scope, signal: abort.signal });
  const rejected = assert.rejects(collecting, /detached the debugger during diagnostics/, 'the sampling delay rejects');
  await new Promise((resolve) => setImmediate(resolve));
  api.debugger.onDetach.emit({ tabId: tabId + 1 });
  assert.equal(api.debugger.onEvent.size(), 1, 'an unrelated detach leaves sampling active');
  api.debugger.onDetach.emit({ tabId });
  api.debugger.onEvent.emit({ tabId }, 'Runtime.executionContextsCleared');
  await rejected;
  assert.equal(api.debugger.onEvent.size(), 0, 'the canceled sample removes its event listener');
  assert.equal(api.debugger.onDetach.size(), 0, 'the canceled sample removes its detach listeners');
  assert.equal(api.webNavigation.onCommitted.size(), 0, 'the canceled sample removes its navigation listener');
});

function transferredBytes(messages, id) {
  return messages.filter((message) => message.operation === 'append' && (id === undefined || message.id === id))
    .map(({ data }) => atob(data)).join('');
}

function fakeExports(options) {
  const { api, calls } = fakeDebugger(options);
  const messages = [];
  const downloads = [];
  let open = false;
  api.runtime = {
    getURL: (file) => 'chrome-extension://fixture/' + file,
    getContexts: async () => open ? [{}] : [],
    sendMessage: async (message) => {
      messages.push(message);
      return message.operation === 'finish' ? { url: 'blob:chrome-extension://fixture/temporary' } : {};
    },
  };
  api.offscreen = { createDocument: async () => { open = true; } };
  api.downloads = {
    onChanged: eventSource(),
    download: async (options) => { downloads.push(options); return downloads.length; },
    search: async () => [{ state: 'complete', filename: '/downloads/' + downloads.at(-1).filename, fileSize: transferredBytes(messages, messages.filter(({ operation }) => operation === 'finish').at(-1).id).length }],
  };
  return { api, calls, messages, downloads };
}

test('PDF export streams bounded bytes into an offscreen blob and returns a local-download receipt', async () => {
  const { api, calls, messages, downloads } = fakeExports({ sendCommand(method) {
    if (method === 'Page.printToPDF') return { stream: 'pdf' };
    if (method === 'IO.read') return { data: btoa('%PDF-1.7'), base64Encoded: true, eof: true };
    return {};
  } });
  const result = await createChromeExports(api).exportPdf(scope);
  assert.deepEqual(result, { downloadId: 1, path: '/downloads/ainsep-page.pdf', filename: 'ainsep-page.pdf', bytes: 8, fileId: null, mimeType: 'application/pdf', complete: true });
  assert.deepEqual(calls.map(([name]) => name), ['attach', 'Page.printToPDF', 'IO.read', 'IO.close', 'detach']);
  assert.equal(transferredBytes(messages), '%PDF-1.7');
  assert.equal(messages.at(-1).operation, 'revoke');
  assert.equal(downloads[0].url, 'blob:chrome-extension://fixture/temporary');
});

test('downloads fetch the exact URL across origins and enforce the byte bound', async () => {
  const { api, messages, downloads } = fakeExports();
  const url = 'https://another.test/report%20name.csv?scope=fixture';
  const requests = [];
  const exporter = createChromeExports(api, { fetcher: async (address, init) => {
    requests.push({ address, init });
    const response = new Response('one,two', { headers: address.endsWith('/large') ? { 'Content-Length': '9000000' } : {} });
    return Object.defineProperty(response, 'url', { value: address });
  } });
  await assert.rejects(exporter.download({ ...scope, url: url + '#fragment' }), /no fragment/);
  const result = await exporter.download({ ...scope, url });
  assert.deepEqual(result, { downloadId: 1, path: '/downloads/ainsep-report name.csv', filename: 'ainsep-report name.csv', bytes: 7 });
  assert.equal(requests[0].address, url);
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(transferredBytes(messages), 'one,two');
  assert.equal(downloads[0].url, 'blob:chrome-extension://fixture/temporary');
  await assert.rejects(exporter.download({ ...scope, url: origin + '/large' }), /8 MiB/);
  assert.equal(downloads.length, 1);
});

test('Chrome rejects unavailable download capabilities and invalid offscreen replies', async () => {
  const { api, downloads } = fakeExports();
  const url = origin + '/file';
  const options = { fetcher: async () => Object.defineProperty(new Response('file'), 'url', { value: url }) };
  const download = (api) => createChromeExports(api, options).download({ ...scope, url });
  const needsAccess = { message: 'Chrome needs offscreen and downloads access to save local files.' };
  await assert.rejects(download({ ...api, offscreen: undefined }), needsAccess, 'offscreen access is required');
  await assert.rejects(download({ ...api, downloads: {} }), needsAccess, 'download access is required');

  for (const [reply, message] of [
    [{ error: 'Blob service failed.' }, 'Blob service failed.'],
    [undefined, 'Chrome could not prepare a local download.'],
    [{}, 'Chrome could not prepare a local download.'],
    [{ url: 'blob:chrome-extension://another-extension/temporary' }, 'Chrome could not prepare a local download.'],
  ]) {
    api.runtime.sendMessage = async () => reply;
    await assert.rejects(download(api), { message }, 'an offscreen reply must contain a local extension URL');
  }
  assert.deepEqual(downloads, [], 'a rejected reply never reaches the vendor download API');
});

test('concurrent downloads share offscreen creation and later reuse an open document', async (t) => {
  const { api, messages, downloads } = fakeExports();
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const originalCreate = api.offscreen.createDocument;
  const createDocument = t.mock.method(api.offscreen, 'createDocument', async () => {
    entered.resolve();
    await resume.promise;
    await originalCreate();
  });
  const getContexts = t.mock.method(api.runtime, 'getContexts');
  const url = origin + '/file';
  const data = 'x'.repeat(8193);
  let sequence = 0;
  const { download } = createChromeExports(api, {
    fetcher: async () => Object.defineProperty(new Response(data), 'url', { value: url }),
    newId: () => String(++sequence),
  });
  const first = download({ ...scope, url });
  await entered.promise;
  const second = download({ ...scope, url });
  await new Promise((resolve) => setImmediate(resolve));
  resume.resolve();
  await Promise.all([first, second]);
  await download({ ...scope, url });
  assert.equal(createDocument.mock.callCount(), 1, 'overlapping and later saves reuse the offscreen document');
  assert.equal(getContexts.mock.callCount(), 2, 'the overlapping saves share one context query');
  const created = messages.filter((message) => message.operation === 'start');
  assert.deepEqual(created.map((message) => message.id), ['1', '2', '3'], 'each blob has an independent ID');
  assert.equal(transferredBytes(messages, created[0].id), data, 'base64 encoding retains bytes across chunk boundaries');
  assert.equal(downloads.length, 3, 'all three approved files were saved');
});

test('PDF export accepts mixed stream encodings and keeps a save error when revocation fails', async (t) => {
  const chunks = [{ data: '%PDF-', eof: false }, { data: btoa('fixture'), base64Encoded: true, eof: true }];
  const { api, calls } = fakeExports({ sendCommand(method) {
    if (method === 'Page.printToPDF') return { stream: 'pdf' };
    if (method === 'IO.read') return chunks.shift();
    if (method === 'IO.close') throw new Error('Chrome already closed the stream.');
  } });
  const vendorMessage = api.runtime.sendMessage;
  const sendMessage = t.mock.method(api.runtime, 'sendMessage', async (message) => {
    if (message.operation === 'revoke') throw new Error('The offscreen page closed.');
    return vendorMessage(message);
  });
  const failure = new Error('The destination is unavailable.');
  api.downloads.download = async () => { throw failure; };
  const getFrames = t.mock.fn(async () => [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: origin }]);
  const { exportPdf } = createChromeExports(api);
  await assert.rejects(exportPdf({ ...scope, getFrames }), failure, 'a revocation rejection cannot replace the save error');
  assert.equal(getFrames.mock.callCount(), 4, 'the scoped frame lookup verifies attachment and both stream reads');
  assert.deepEqual(
    calls.map(([method]) => method),
    ['attach', 'Page.printToPDF', 'IO.read', 'IO.read', 'IO.close', 'detach'],
    'a closed stream still releases the debugger before saving',
  );
  const messages = sendMessage.mock.calls.map((call) => call.arguments[0]);
  const [start] = messages;
  assert.equal(transferredBytes(messages), '%PDF-fixture', 'the text and base64 chunks retain stream order');
  assert.deepEqual(messages.at(-1), { type: start.type, operation: 'revoke', id: start.id }, 'save failure revokes its blob');
});

for (const [stream, message, expected] of [
  [undefined, 'Chrome did not produce a printable PDF stream.', ['attach', 'Page.printToPDF', 'detach']],
  ['pdf', 'Chrome returned an empty PDF stream chunk.', ['attach', 'Page.printToPDF', 'IO.read', 'IO.close', 'detach']],
]) {
  test(`PDF export rejects stream ${stream ?? 'absence'} without saving`, async () => {
    const { api, calls, downloads } = fakeExports({ sendCommand(method) {
      if (method === 'Page.printToPDF') return { stream };
      if (method === 'IO.read') return { data: '', eof: false };
    } });
    await assert.rejects(createChromeExports(api).exportPdf(scope), { message }, 'reject invalid PDF stream progress');
    assert.deepEqual(calls.map(([method]) => method), expected, 'close any open stream and release the debugger');
    assert.deepEqual(downloads, [], 'invalid PDF bytes never reach downloads');
  });
}

test('generated Chrome files preserve MIME type and split large source chunks across offscreen messages', async () => {
  const { api, messages } = fakeExports();
  const text = 'report'.repeat(70_000);
  const data = new TextEncoder().encode(text);
  const file = { chunks: [data], bytes: data.length };
  const { saveGenerated } = createChromeExports(api);
  const receipt = await saveGenerated(scope, file, { filename: 'report.json', mimeType: 'application/json' });
  assert.equal(receipt.mimeType, 'application/json');
  assert.equal(receipt.bytes, file.bytes);
  assert.deepEqual(messages.map(({ operation }) => operation), ['start', 'append', 'append', 'finish', 'revoke']);
  assert.equal(messages[0].mimeType, 'application/octet-stream', 'the blob uses download transport MIME');
  assert.equal(transferredBytes(messages), text);
});
