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
        assert.deepEqual(query, query.windowId ? { active: true, windowId: 3 } : { active: true, lastFocusedWindow: true });
        return query.windowId ? [activeTab] : [];
      },
      update: async (id, update) => { assert.deepEqual([id, update], [tabId, { url }]); return activeTab; },
      create: async (update) => { assert.deepEqual(update, { url, active: false }); return activeTab; },
      remove: async (id) => assert.equal(id, tabId),
    },
    webNavigation: { getAllFrames: async (request) => { assert.deepEqual(request, { tabId }); return frames; } },
    permissions: { contains: async (request) => { assert.deepEqual(request, { origins: [origin + '/*'] }); return true; } },
  });
  const { browser, capture, diagnostics, files } = ports;
  assert.deepEqual(await browser.tab(tabId), { id: tabId });
  assert.equal(await browser.activeTab(3), activeTab);
  assert.equal(await browser.activeTab(), undefined);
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

test('diagnostics and PDF fail while a dialog watch holds the debugger', async (t) => {
  const { api, calls } = fakeDebugger();
  const ports = createChromePorts(api);
  const dialogs = ports.dialogs(() => {});
  t.after(() => dialogs.stop(tabId));
  await dialogs.watch({ ...scope, check: async () => {} });
  await assert.rejects(ports.diagnostics(scope), /current Chrome debugger activity/);
  await assert.rejects(ports.files.exportPdf(scope), /current Chrome debugger activity/);
  assert.deepEqual(calls.map(([method]) => method), ['attach', 'Page.enable']);
  assert.equal(dialogs.status(tabId).watching, true);
});

test('diagnostics expose bounded same-origin metadata without reading or returning page payloads', async () => {
  const secret = 'fixture-private-token';
  const foreign = 'https://third-party.test';
  const { api, calls } = fakeDebugger({ sendCommand(method, { target, onEvent }) {
    if (method === 'Page.getFrameTree') return { frameTree: {
      frame: { id: 'main', loaderId: 'loader', url: origin },
      childFrames: [{ frame: { id: 'other', loaderId: 'loader-other', url: foreign } }],
    } };
    const emit = (name, payload) => onEvent.emit(target, name, payload);
    if (method === 'Runtime.enable') {
      emit('Runtime.executionContextCreated', { context: { id: 1, origin, auxData: { frameId: 'main', isDefault: true } } });
      emit('Runtime.executionContextCreated', { context: { id: 2, origin: foreign, auxData: { frameId: 'other', isDefault: true } } });
      emit('Runtime.consoleAPICalled', { type: 'warning', timestamp: Date.now(), executionContextId: 1, args: [{ value: secret }] });
      emit('Runtime.consoleAPICalled', { type: 'error', timestamp: Date.now(), executionContextId: 2, args: [{ value: secret }] });
      emit('Runtime.consoleAPICalled', { type: 'info', timestamp: 1, executionContextId: 1 });
      emit('Runtime.consoleAPICalled', { type: 'info', timestamp: NaN, executionContextId: 1 });
      emit('Runtime.exceptionThrown', { timestamp: Date.now(), exceptionDetails: { executionContextId: 2 } });
      emit('Runtime.exceptionThrown', { timestamp: Date.now() });
      emit('Runtime.exceptionThrown', { timestamp: Date.now(), exceptionDetails: { executionContextId: 1, text: secret } });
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
  assert.deepEqual(result.console, { levels: { warning: 1 }, uncaughtExceptions: 1 },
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
  const { api, calls } = fakeDebugger({ sendCommand(method, { onCommitted }) {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'loader', url: origin } } };
    if (method === 'Network.enable') {
      onCommitted.emit({ tabId: tabId + 1, frameId: 0, documentId: 'unshared-document' });
      onCommitted.emit({ tabId, frameId: 0, documentId: 'other-document' });
      onCommitted.emit({ tabId, frameId: 0, documentId: scope.documentId });
    }
    return {};
  } });
  await assert.rejects(collectDiagnostics(api, { ...scope, durationMs: 250 }), /shared page changed/);
  assert.equal(api.webNavigation.onCommitted.size(), 0);
  assert.deepEqual(calls.at(-1), ['detach', { tabId }]);
});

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
      return message.operation === 'create' ? { url: 'blob:chrome-extension://fixture/temporary' } : {};
    },
  };
  api.offscreen = { createDocument: async () => { open = true; } };
  api.downloads = {
    onChanged: eventSource(),
    download: async (options) => { downloads.push(options); return downloads.length; },
    search: async () => [{ state: 'complete' }],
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
  assert.deepEqual(result, { downloadId: 1, filename: 'ainsep-page.pdf', bytes: 8 });
  assert.deepEqual(calls.map(([name]) => name), ['attach', 'Page.printToPDF', 'IO.read', 'IO.close', 'detach']);
  assert.equal(atob(messages[0].data), '%PDF-1.7');
  assert.equal(messages.at(-1).operation, 'revoke');
  assert.equal(downloads[0].url, 'blob:chrome-extension://fixture/temporary');
});

test('approved downloads fetch only the exact safe same-origin URL and enforce the byte bound', async () => {
  const { api, messages, downloads } = fakeExports();
  const url = origin + '/report%20name.csv?scope=fixture';
  const requests = [];
  const exporter = createChromeExports(api, { fetcher: async (address, init) => {
    requests.push({ address, init });
    const response = new Response('one,two', { headers: address.endsWith('/large') ? { 'Content-Length': '9000000' } : {} });
    return Object.defineProperty(response, 'url', { value: address });
  } });
  await assert.rejects(exporter.download({ ...scope, url: 'https://another.test/report.csv' }), /same.*site|shared site/);
  await assert.rejects(exporter.download({ ...scope, url: url + '#fragment' }), /no fragment/);
  const result = await exporter.download({ ...scope, url });
  assert.deepEqual(result, { downloadId: 1, filename: 'ainsep-report name.csv', bytes: 7 });
  assert.equal(requests[0].address, url);
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(atob(messages[0].data), 'one,two');
  assert.equal(downloads[0].url, 'blob:chrome-extension://fixture/temporary');
  await assert.rejects(exporter.download({ ...scope, url: origin + '/large' }), /8 MiB/);
  assert.equal(downloads.length, 1);
});
