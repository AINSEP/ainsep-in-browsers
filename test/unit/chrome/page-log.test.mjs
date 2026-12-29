import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createPageLog } from '../../../src/chrome/page-log.js';
import { createChromePorts } from '../../../src/chrome/ports.js';
import { collectDiagnostics } from '../../../src/chrome/diagnostics.js';
import { maxEntries, maxLogReplyBytes } from '../../../src/core/activity-log.js';

const tabId = 7;
const origin = 'https://fixture.test';
const foreign = 'https://third-party.test';
const scope = { tabId, origin, documentId: 'doc' };

function eventSource() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => [...listeners].forEach((listener) => listener(...args)),
    size: () => listeners.size,
  };
}

function fakeChrome(reply = () => {}) {
  const state = { frames: [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: `${origin}/` }] };
  const calls = [];
  const onEvent = eventSource();
  const onDetach = eventSource();
  const api = {
    webNavigation: { getAllFrames: async () => state.frames },
    debugger: {
      onEvent,
      onDetach,
      attach: async () => calls.push(['attach']),
      detach: async () => calls.push(['detach']),
      async sendCommand(target, method, params) {
        calls.push([method, params]);
        const result = await reply(method, emit, { state, target, params });
        if (method === 'Target.getTargetInfo') return result ?? { targetInfo: { targetId: target.sessionId } };
        return result ?? {};
      },
    },
  };
  function emit(method, params, sessionId) {
    onEvent.emit({ tabId, sessionId }, method, params);
  }
  const methods = () => calls.map(([method]) => method);
  return { api, calls, state, methods, emit, onEvent, onDetach };
}

const context = (id, contextOrigin = origin, isDefault = true) => ({
  context: { id, uniqueId: `context-${id}`, origin: contextOrigin, auxData: { isDefault, frameId: `frame-${id}` } },
});
const log = (text, extra = {}) => ({
  type: 'log',
  executionContextId: 1,
  timestamp: 1000,
  args: [{ type: 'string', value: text }],
  ...extra,
});
const request = (requestId, extra = {}) => ({
  requestId,
  documentURL: `${origin}/page`,
  request: { url: `${origin}/${requestId}`, method: 'POST' },
  type: 'Fetch',
  timestamp: 10,
  ...extra,
});

test('tab-scoped browser network events fill the child startup gap and are matched to debugger requests', async () => {
  const { api, emit, onDetach, calls } = fakeChrome();
  const onBeforeRequest = eventSource();
  const onCompleted = eventSource();
  const onErrorOccurred = eventSource();
  const onBeforeRedirect = eventSource();
  api.webRequest = { onBeforeRequest, onCompleted, onErrorOccurred, onBeforeRedirect };
  const addListener = onBeforeRequest.addListener;
  onBeforeRequest.addListener = (listener, filter) => {
    assert.deepEqual(filter, { tabId, urls: ['<all_urls>'] });
    addListener(listener);
  };
  const log = createPageLog(api);
  await log.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  const query = { kind: 'network', detail: true };
  await log.read(tabId, query);
  assert.equal(calls.find(([method]) => method === 'Target.setAutoAttach')[1].waitForDebuggerOnStart, false);

  const start = (id, changes) => ({
    requestId: id,
    initiator: origin,
    url: `${origin}/${id}`,
    type: 'xmlhttprequest',
    method: 'POST',
    timeStamp: 10_000,
    ...changes,
  });
  const browserFirst = start('browser-first');
  const debuggerFirst = start('debugger-first');
  const startup = start('startup', { initiator: 'http://frame.test', url: `${foreign}/startup?token=secret` });
  onBeforeRequest.emit(browserFirst);
  emit('Network.requestWillBeSent', request('browser-first', { wallTime: 10 }));
  emit('Network.requestWillBeSent', request('debugger-first', { wallTime: 10 }));
  onBeforeRequest.emit(debuggerFirst);
  emit('Network.requestWillBeSent', request('navigation', { type: 'Document' }));
  onBeforeRequest.emit(start('main-frame', { type: 'main_frame' }));
  onBeforeRequest.emit(start('sub-frame', { type: 'sub_frame' }));
  onBeforeRequest.emit(start('no-initiator', { initiator: undefined }));
  onBeforeRequest.emit(start('not-web', { initiator: 'chrome-extension://extension' }));
  onCompleted.emit({ requestId: 'browser-first', timeStamp: 10_030, statusCode: 204 });
  onCompleted.emit({ requestId: 'debugger-first', timeStamp: 10_030, statusCode: 204 });
  onBeforeRequest.emit(startup);
  const redirectUrl = `${foreign}/startup-next`;
  onBeforeRedirect.emit({ requestId: 'startup', timeStamp: 10_010, statusCode: 307, redirectUrl });
  onBeforeRedirect.emit({ requestId: 'missing' });
  onBeforeRequest.emit({ ...startup, type: 'script', url: redirectUrl, timeStamp: 10_011 });
  onErrorOccurred.emit({ requestId: 'startup', timeStamp: 10_010, error: 'net::ERR_ABORTED' });
  const observed = await log.networkRecords(tabId, {});
  assert.equal(observed.length, 5);
  assert.equal(observed.find(({ url }) => url.endsWith('/browser-first')).type, 'Fetch');
  const first = observed.find(({ status }) => status === 307);
  const second = observed.find(({ redirectFrom }) => redirectFrom === first.requestId);
  assert.match(first.url, /token=/);
  assert.doesNotMatch(first.url, /secret/);
  assert.equal(first.redirectUrl, redirectUrl);
  assert.equal(first.durationMs, 10);
  assert.equal(second.failed, 'net::ERR_ABORTED');
  assert.equal(second.complete, true);
  assert.equal(second.type, 'Other');

  // A similar request outside the pairing window is independent, even if its URL and method agree.
  emit('Network.requestWillBeSent', request('later', { wallTime: 15 }));
  onBeforeRequest.emit(start('later', { timeStamp: 16_000 }));
  assert.equal((await log.networkRecords(tabId, { urlPattern: '/later' })).length, 2);

  onDetach.emit({ tabId });
  assert.equal(onBeforeRequest.size() + onCompleted.size() + onBeforeRedirect.size() + onErrorOccurred.size(), 0);
});

test('a partially registered browser network observer cleans up when registration fails', async () => {
  const { api } = fakeChrome();
  const onBeforeRequest = eventSource();
  const onBeforeRedirect = eventSource();
  onBeforeRedirect.addListener = () => {
    throw new Error('network observation unavailable');
  };
  api.webRequest = { onBeforeRequest, onBeforeRedirect, onCompleted: eventSource(), onErrorOccurred: eventSource() };
  const log = createPageLog(api);
  await log.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  assert.equal(log.tracking(tabId), true);
  assert.equal(onBeforeRequest.size(), 0);
  await log.stop(tabId);
});

test('startup metadata bounds unfinished requests, browser observations, and redirects', async () => {
  const { api } = fakeChrome();
  const onBeforeRequest = eventSource();
  const onBeforeRedirect = eventSource();
  api.webRequest = { onBeforeRequest, onBeforeRedirect, onCompleted: eventSource(), onErrorOccurred: eventSource() };
  const log = createPageLog(api);
  await log.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  const event = (requestId) => ({
    requestId,
    initiator: origin,
    url: `${origin}/${requestId}`,
    method: 'GET',
    timeStamp: 10,
  });
  for (let index = 0; index <= maxEntries; index++) {
    onBeforeRequest.emit(event(`redirect-${index}`));
    onBeforeRedirect.emit({ requestId: `redirect-${index}`, timeStamp: 10, redirectUrl: `${origin}/next` });
    onBeforeRequest.emit(event(`unfinished-${index}`));
  }
  const { total, discarded } = await log.read(tabId, { kind: 'network', limit: 1 });
  assert.equal(total, maxEntries);
  assert.equal(discarded, maxEntries + 2);
  await log.stop(tabId);
});

test('tracking starts once and records replayed console messages from the shared site', async () => {
  const { api, calls, methods, onEvent, emit } = fakeChrome((method, emitEvent) => {
    if (method !== 'Runtime.enable') return;
    emitEvent('Runtime.executionContextCreated', context(1));
    emitEvent('Runtime.executionContextCreated', context(2, foreign));
    emitEvent('Runtime.executionContextCreated', context(3, origin, false));
    emitEvent('Runtime.executionContextCreated', context(3, origin, false));
    emitEvent('Runtime.executionContextCreated', context(4, ''));
    emitEvent('Runtime.executionContextCreated');
    emitEvent('Runtime.consoleAPICalled', log('replayed', { timestamp: 900 }));
  });
  const { devtools } = createChromePorts(api);
  assert.equal(devtools.tracking(tabId), false);
  const started = await devtools.startLog(scope);
  assert.deepEqual(started, { tracking: true, startedAt: started.startedAt });
  assert.equal(typeof started.startedAt, 'number');
  assert.equal(devtools.tracking(tabId), true);
  assert.deepEqual(methods(), ['attach', 'Runtime.enable', 'Page.getFrameTree', 'Network.enable']);
  assert.equal(calls.at(-1)[1], undefined, 'Chrome keeps its usual body buffers');
  await devtools.startLog(scope);
  assert.equal(calls.length, 4, 'a second start keeps the running tracker');

  const frame = { url: `${origin}/app.js`, lineNumber: 4 };
  emit('Runtime.consoleAPICalled', {
    type: 'warning',
    executionContextId: 1,
    timestamp: 1001,
    args: [
      { type: 'number', value: 2 },
      { type: 'number', unserializableValue: 'NaN' },
      { type: 'object', description: 'Object' },
      { type: 'undefined' },
    ],
    stackTrace: { callFrames: [frame] },
  });
  emit('Runtime.consoleAPICalled', { type: 'assert', executionContextId: 1, timestamp: 1002 });
  emit(
    'Runtime.consoleAPICalled',
    log('trace call', { type: 'trace', timestamp: 1003, stackTrace: { callFrames: [{ lineNumber: 1.5 }] } }),
  );
  emit('Runtime.exceptionThrown', {
    timestamp: 1004,
    exceptionDetails: {
      executionContextId: 1,
      text: 'Uncaught',
      exception: { description: 'TypeError: boom' },
      url: `${origin}/app.js`,
      lineNumber: 0,
    },
  });
  emit('Runtime.exceptionThrown', {
    timestamp: 1005,
    exceptionDetails: { executionContextId: 1, text: 'Uncaught SyntaxError' },
  });
  emit('Runtime.exceptionThrown', { timestamp: 1006, exceptionDetails: { executionContextId: 1 } });
  emit('Runtime.exceptionThrown', { timestamp: 1007 });
  emit('Runtime.consoleAPICalled', log('foreign', { executionContextId: 2, timestamp: 1008 }));
  emit('Runtime.consoleAPICalled', log('isolated', { executionContextId: 3, timestamp: 1009 }));
  emit('Runtime.consoleAPICalled', log('no time', { timestamp: Number.NaN }));
  onEvent.emit({ tabId: tabId + 1 }, 'Runtime.consoleAPICalled', log('other tab', { timestamp: 1010 }));
  onEvent.emit({ tabId, sessionId: 'worker' }, 'Runtime.consoleAPICalled', log('worker', { timestamp: 1011 }));
  emit('Debugger.paused', {});

  const read = devtools.readLog(tabId, { origin, kind: 'console' });
  assert.deepEqual(read.entries, [
    { level: 'log', text: 'replayed', timestamp: 900 },
    { level: 'warning', text: '2 NaN Object undefined', url: `${origin}/app.js`, line: 5, timestamp: 1001 },
    { level: 'error', text: '', timestamp: 1002 },
    { level: 'other', text: 'trace call', timestamp: 1003 },
    { level: 'error', exception: true, text: 'TypeError: boom', url: `${origin}/app.js`, line: 1, timestamp: 1004 },
    { level: 'error', exception: true, text: 'Uncaught SyntaxError', timestamp: 1005 },
    { level: 'error', exception: true, text: 'Uncaught', timestamp: 1006 },
    { level: 'log', text: 'foreign', timestamp: 1008 },
  ]);
  assert.equal(read.total, 8);
  assert.equal(read.truncated, false);
  assert.equal(Object.hasOwn(read, 'discarded'), false);
  assert.equal(read.entries.at(-1).text, 'foreign', 'embedded documents are part of the tab log');
  await devtools.stopLog(tabId);
});

test('console reads filter, limit, clear and drop messages replayed by a Runtime restart', async () => {
  const { api, emit } = fakeChrome();
  const pageLog = createPageLog(api, { now: () => 42 });
  assert.deepEqual(await pageLog.start({ ...scope, getFrames: api.webNavigation.getAllFrames }), {
    tracking: true,
    startedAt: 42,
  });
  emit('Runtime.executionContextCreated', context(1));
  emit('Runtime.consoleAPICalled', log('Loaded'));
  emit('Runtime.consoleAPICalled', log('Request FAILED', { type: 'error', timestamp: 1001 }));
  emit('Runtime.consoleAPICalled', log('request ok', { timestamp: 1002 }));
  const read = (query) => pageLog.read(tabId, { origin, kind: 'console', ...query });
  assert.deepEqual(
    read({ pattern: 'request' }).entries.map(({ text }) => text),
    ['Request FAILED', 'request ok'],
  );
  assert.deepEqual(
    read({ onlyErrors: true }).entries.map(({ text }) => text),
    ['Request FAILED'],
  );
  const limited = read({ limit: 1 });
  assert.deepEqual(
    [limited.entries.map(({ text }) => text), limited.total, limited.truncated],
    [['request ok'], 3, true],
  );

  // Another lease restarted Runtime: Chrome clears contexts, reports them again and replays stored messages.
  emit('Runtime.executionContextsCleared');
  emit('Runtime.executionContextCreated', context(1));
  emit('Runtime.consoleAPICalled', log('Loaded'));
  emit('Runtime.consoleAPICalled', log('during restart', { timestamp: 1003 }));
  emit('Runtime.executionContextCreated', context(1));
  emit('Runtime.consoleAPICalled', log('request ok', { timestamp: 1002 }));
  emit('Runtime.executionContextDestroyed', { executionContextId: 1 });
  emit('Runtime.consoleAPICalled', log('after destroy', { timestamp: 1004 }));
  assert.deepEqual(
    read({ clear: true }).entries.map(({ text }) => text),
    ['Loaded', 'Request FAILED', 'request ok', 'during restart'],
  );
  assert.deepEqual(read().entries, [], 'clear empties the buffer');
  await pageLog.stop(tabId);
  await pageLog.stop(tabId);
});

test('console reads remove handled rejections while retaining errors from a previous renderer', async () => {
  const { api, emit } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  emit('Runtime.executionContextCreated', context(1));
  const reject = (text, exceptionId, timestamp) =>
    emit('Runtime.exceptionThrown', { timestamp, exceptionDetails: { executionContextId: 1, exceptionId, text } });
  const revoke = (exceptionId) => emit('Runtime.exceptionRevoked', { exceptionId });
  const read = () => devtools.readLog(tabId, { origin, kind: 'console', onlyErrors: true }).entries;

  reject('handled', 1, 1000);
  reject('older error', 2, 1001);
  emit('Runtime.consoleAPICalled', log('ordinary error', { type: 'error', timestamp: 1002 }));
  revoke(undefined);
  assert.deepEqual(
    read().map(({ text }) => text),
    ['handled', 'older error', 'ordinary error'],
  );
  revoke(1);
  emit('Runtime.executionContextsCleared');
  revoke(2);
  const replacement = context(1);
  replacement.context.uniqueId = 'replacement';
  emit('Runtime.executionContextCreated', replacement);
  revoke(2);
  reject('handled in replacement', 2, 1003);
  revoke(2);
  assert.deepEqual(read(), [
    { level: 'error', exception: true, text: 'older error', timestamp: 1001 },
    { level: 'error', text: 'ordinary error', timestamp: 1002 },
  ]);
  await devtools.stopLog(tabId);
});

test('logged objects are read as JSON before their references are released', async () => {
  const replies = [];
  const { api, emit, methods } = fakeChrome((method) => {
    if (method === 'Runtime.getProperties') return new Promise((resolve) => replies.push(resolve));
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  emit('Runtime.executionContextCreated', context(1));
  const user = { type: 'object', objectId: 'user', description: 'Object' };
  emit('Runtime.consoleAPICalled', log('', { args: [{ type: 'string', value: 'user' }, user] }));
  emit('Runtime.consoleAPICalled', log('', { args: [user], executionContextId: 9 }));
  assert.equal(replies.length, 1, 'an object from an untracked context is not read');

  devtools.readLog(tabId, { origin, kind: 'network', limit: 50 });
  assert.equal(methods().includes('Runtime.releaseObjectGroup'), false, 'the pending copy keeps its references');
  const reading = devtools.readLog(tabId, { origin, kind: 'console', limit: 50 });
  replies[0]({ result: [{ name: 'id', enumerable: true, value: { type: 'number', value: 4 } }] });
  const { entries } = await reading;
  assert.deepEqual(
    entries.map(({ text }) => text),
    ['user {"id":4}'],
  );
  assert.equal(methods().at(-1), 'Runtime.releaseObjectGroup');
});

test('each console and network read releases the console object group', async () => {
  const { api, calls } = fakeChrome((method) => {
    if (method === 'Runtime.releaseObjectGroup') throw new Error('Chrome detached before releasing console objects');
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  for (const kind of ['console', 'network']) assert.deepEqual(devtools.readLog(tabId, { origin, kind }).entries, []);
  assert.deepEqual(calls.slice(-2), [
    ['Runtime.releaseObjectGroup', { objectGroup: 'console' }],
    ['Runtime.releaseObjectGroup', { objectGroup: 'console' }],
  ]);
  await devtools.stopLog(tabId);
});

test('network tracking records request metadata, redirects and failures for pages of the shared site', async () => {
  const { api, emit } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  emit('Network.requestWillBeSent', request('fetch'));
  emit('Network.responseReceived', {
    requestId: 'fetch',
    response: { status: 201, statusText: 'Created', mimeType: 'application/json' },
  });
  emit('Network.loadingFinished', { requestId: 'fetch', timestamp: 10.25 });
  emit('Network.requestWillBeSent', request('moved', { request: { url: `${origin}/old` }, type: undefined }));
  emit(
    'Network.requestWillBeSent',
    request('moved', { timestamp: 10.5, redirectResponse: { status: 301, statusText: 'Moved' } }),
  );
  emit('Network.responseReceived', { requestId: 'moved' });
  emit('Network.loadingFinished', { requestId: 'moved' });
  emit('Network.requestWillBeSent', request('cancel', { request: { url: `${foreign}/pixel`, method: 'GET' } }));
  emit('Network.loadingFailed', { requestId: 'cancel', canceled: true, errorText: 'net::ERR_ABORTED', timestamp: 9 });
  emit('Network.requestWillBeSent', request('offline'));
  emit('Network.loadingFailed', { requestId: 'offline', errorText: 'net::ERR_INTERNET_DISCONNECTED' });
  emit('Network.requestWillBeSent', request('unknown'));
  emit('Network.responseReceived', { requestId: 'unknown', response: { status: 'bad' } });
  emit('Network.loadingFailed', { requestId: 'unknown' });
  emit('Network.loadingFailed', { requestId: 'never-started' });
  emit('Network.responseReceived', { requestId: 'never-started', response: { status: 200 } });
  emit('Network.requestWillBeSent', request('redirect-unknown', { redirectResponse: { status: 302 } }));
  emit('Network.requestWillBeSent', request('foreign-page', { documentURL: `${foreign}/` }));
  emit('Network.requestWillBeSent', request('no-document', { documentURL: 'not a url' }));
  emit('Network.requestWillBeSent', request('no-url', { request: {} }));

  const read = (query) => devtools.readLog(tabId, { origin, kind: 'network', ...query }).entries;
  const entries = read();
  assert.equal(new Set(entries.map(({ requestId }) => requestId)).size, entries.length);
  assert.equal(entries[2].redirectFrom, entries[1].requestId);
  assert.deepEqual(
    entries.map((entry) => {
      const metadata = { ...entry };
      delete metadata.requestId;
      delete metadata.redirectFrom;
      return metadata;
    }),
    [
      {
        url: `${origin}/fetch`,
        method: 'POST',
        type: 'Fetch',
        status: 201,
        statusText: 'Created',
        mimeType: 'application/json',
        durationMs: 250,
      },
      { url: `${origin}/old`, method: 'GET', type: 'Other', status: 301, statusText: 'Moved', durationMs: 500 },
      { url: `${origin}/moved`, method: 'POST', type: 'Fetch' },
      { url: `${foreign}/pixel`, method: 'GET', type: 'Fetch', failed: 'canceled' },
      { url: `${origin}/offline`, method: 'POST', type: 'Fetch', failed: 'net::ERR_INTERNET_DISCONNECTED' },
      { url: `${origin}/unknown`, method: 'POST', type: 'Fetch', failed: 'failed' },
      { url: `${origin}/redirect-unknown`, method: 'POST', type: 'Fetch' },
      { url: `${origin}/foreign-page`, method: 'POST', type: 'Fetch' },
    ],
  );
  assert.deepEqual(
    read({ urlPattern: 'third-party' }).map(({ url }) => url),
    [`${foreign}/pixel`],
  );
  assert.deepEqual(read({ urlPattern: 'THIRD' }), [], 'URL patterns are literal and case-sensitive');
  await devtools.stopLog(tabId);
});

test('buffers, pending requests, text and replies stay bounded', async () => {
  const { api, emit } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  emit('Runtime.executionContextCreated', context(1));
  for (let index = 0; index < maxEntries + 5; index++)
    emit('Runtime.consoleAPICalled', log(`message ${index}`, { timestamp: 1000 + index }));
  const capped = devtools.readLog(tabId, { origin, kind: 'console', limit: 500 });
  assert.equal(capped.total, maxEntries, 'keep the newest messages');
  assert.equal(capped.discarded, 5, 'report discarded older messages');
  assert.equal(capped.entries.at(-1).text, `message ${maxEntries + 4}`);
  assert.equal(capped.entries.length, 500);
  assert.equal(capped.nextOffset, 500);
  const older = devtools.readLog(tabId, { origin, kind: 'console', limit: 500, offset: capped.nextOffset });
  assert.equal(older.entries.at(-1).text, `message ${maxEntries - 496}`);

  emit('Runtime.consoleAPICalled', log('x'.repeat(3000), { timestamp: 50_000 }));
  const [long] = devtools.readLog(tabId, { origin, kind: 'console', limit: 1 }).entries;
  assert.equal(long.text.length, 3000, 'long text is kept whole');
  for (let index = 0; index < 100; index++)
    emit('Runtime.consoleAPICalled', log('y'.repeat(3000), { timestamp: 60_000 + index }));
  const budget = devtools.readLog(tabId, { origin, kind: 'console', limit: 500 });
  assert.equal(budget.truncated, true, 'the reply budget ends the read early');
  assert.ok(Buffer.byteLength(JSON.stringify(budget.entries)) <= maxLogReplyBytes);

  emit('Network.requestWillBeSent', request('long', { request: { url: `${origin}/${'z'.repeat(2000)}` } }));
  for (let index = 0; index <= maxEntries; index++) emit('Network.requestWillBeSent', request(`poll-${index}`));
  emit('Network.loadingFinished', { requestId: 'long', timestamp: 11 });
  const network = devtools.readLog(tabId, { origin, kind: 'network', urlPattern: 'zzz', limit: 1 }).entries;
  assert.deepEqual(network, [], 'the oldest entry left the full buffer');
  const [last] = devtools.readLog(tabId, { origin, kind: 'network', limit: 1 }).entries;
  assert.equal(last.url, `${origin}/poll-${maxEntries}`);
  await devtools.stopLog(tabId);
});

test('stopping, external detach and failed starts forget the tracker and its listener', async () => {
  const { api, methods, onEvent, onDetach, state } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.stopLog(tabId);
  await devtools.startLog(scope);
  assert.equal(onEvent.size(), 1);
  await devtools.stopLog(tabId);
  assert.equal(onEvent.size(), 0);
  assert.equal(devtools.tracking(tabId), false);
  assert.equal(methods().at(-1), 'detach');
  assert.throws(() => devtools.readLog(tabId, { origin, kind: 'console' }), /tracking stopped/);

  await devtools.startLog(scope);
  onDetach.emit({ tabId });
  assert.equal(devtools.tracking(tabId), false, 'Chrome detaching ends tracking');
  assert.equal(onEvent.size(), 0);

  let reads = 0;
  const pageLog = createPageLog(api);
  const getFrames = async () => (++reads === 2 ? [{ ...state.frames[0], documentId: 'next' }] : state.frames);
  await assert.rejects(pageLog.start({ ...scope, getFrames }), /shared page changed/);
  assert.equal(pageLog.tracking(tabId), false);
  assert.equal(onEvent.size(), 0);
  assert.equal(methods().at(-1), 'detach', 'a failed start releases the debugger');

  const exclusive = await acquireDebugger(api, { tabId });
  await assert.rejects(devtools.startLog(scope), /current Chrome debugger activity/);
  assert.equal(devtools.tracking(tabId), false);
  await exclusive.close();
});

test('an already cancelled start preserves any existing tracker', async () => {
  const { api, methods } = fakeChrome();
  const { devtools } = createChromePorts(api);
  const cancel = new AbortController();
  cancel.abort(new Error('Cancelled'));
  await assert.rejects(devtools.startLog({ ...scope, signal: cancel.signal }), /Cancelled/);
  assert.deepEqual(methods(), []);
  const started = new AbortController();
  await devtools.startLog({ ...scope, signal: started.signal });
  started.abort(new Error('The original read ended'));
  assert.equal(devtools.tracking(tabId), true, 'a successful start outlives the initiating read');
  await assert.rejects(devtools.startLog({ ...scope, signal: cancel.signal }), /Cancelled/);
  assert.equal(devtools.tracking(tabId), true);
  await devtools.stopLog(tabId);
});

test('cancelling during attach leaves no tracker and sends no log commands', async () => {
  const { api, methods, onEvent } = fakeChrome();
  const attaching = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const attach = api.debugger.attach;
  api.debugger.attach = async () => {
    await attach();
    attaching.resolve();
    await pending.promise;
  };
  const { devtools } = createChromePorts(api);
  const abort = new AbortController();
  const opening = devtools.startLog({ ...scope, signal: abort.signal });
  await attaching.promise;
  abort.abort(new Error('Startup cancelled'));
  pending.resolve();
  await assert.rejects(opening, /Startup cancelled/);
  assert.equal(devtools.tracking(tabId), false);
  assert.equal(onEvent.size(), 0);
  assert.deepEqual(methods(), ['attach', 'detach']);
});

test('cancelling startup tears down logging even while a command is pending and a dialog watch is active', async () => {
  const enabling = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const { api, methods, onEvent } = fakeChrome((method) => {
    if (method !== 'Network.enable') return;
    enabling.resolve();
    return pending.promise;
  });
  const { devtools } = createChromePorts(api);
  const watch = await acquireDebugger(api, { tabId, kind: 'watch' });
  const abort = new AbortController();
  const opening = devtools.startLog({ ...scope, signal: abort.signal });
  await enabling.promise;
  abort.abort(new Error('Startup cancelled'));
  await assert.rejects(opening, /Startup cancelled/);
  assert.equal(devtools.tracking(tabId), false);
  assert.equal(onEvent.size(), 1, 'the surviving watch retains the session router');
  assert.deepEqual(methods().slice(-2), ['Runtime.releaseObjectGroup', 'Runtime.disable']);
  assert.ok(!methods().includes('Network.disable'), 'disable waits for the pending enable');
  assert.ok(!methods().includes('detach'), 'the dialog watch still owns the debugger');
  pending.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(methods().at(-1), 'Network.disable');
  await watch.close();
  assert.equal(methods().at(-1), 'detach');
});

test('stopping a running log disables its domains while the dialog watch stays attached', async () => {
  const { api, methods } = fakeChrome();
  const { devtools } = createChromePorts(api);
  const watch = await acquireDebugger(api, { tabId, kind: 'watch' });
  await watch.send('Page.enable');

  let checks = 0;
  await assert.rejects(
    devtools.startLog({
      ...scope,
      check: () => {
        if (++checks === 2) throw new Error('Shared page changed');
      },
    }),
    /Shared page changed/,
  );
  assert.deepEqual(methods(), ['attach', 'Page.enable'], 'there are no log domains to clean up before enable');

  await devtools.startLog(scope);
  await devtools.stopLog(tabId);
  assert.deepEqual(methods().slice(-3), ['Runtime.releaseObjectGroup', 'Network.disable', 'Runtime.disable']);
  await watch.send('Page.handleJavaScriptDialog', { accept: true });
  assert.ok(!methods().includes('detach'));
  await watch.close();
  assert.equal(methods().at(-1), 'detach');
});

test('network detail returns redacted headers and bodies across origins', async () => {
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Network.getResponseBody') return { body: '{"token":"secret","result":"ok"}' };
  });
  const logs = createPageLog(api);
  await logs.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  const query = { origin, kind: 'network', detail: true };
  const enabled = await logs.read(tabId, query);
  assert.deepEqual(enabled.entries, []);
  for (const url of [origin + '/data', foreign + '/hidden']) {
    const start = request(url, {
      request: {
        url,
        method: 'POST',
        headers: { Authorization: 'secret', 'Content-Type': 'application/json' },
        postData: '{"password":"secret","fixture":"yes"}',
      },
    });
    emit('Network.requestWillBeSent', start);
    emit('Network.responseReceived', {
      ...start,
      response: { status: 200, headers: { 'Set-Cookie': 'secret', 'Content-Type': 'application/json' } },
    });
    emit('Network.loadingFinished', { ...start, timestamp: 11 });
  }
  // The response fetch settles asynchronously after loadingFinished.
  await new Promise((resolve) => setImmediate(resolve));
  const [entry, crossOrigin] = logs.read(tabId, query).entries;
  assert.deepEqual(entry.details, {
    requestHeaders: { Authorization: '[redacted]', 'Content-Type': 'application/json' },
    requestBody: { format: 'json', body: { password: '[redacted]', fixture: 'yes' } },
    responseHeaders: { 'Set-Cookie': '[redacted]', 'Content-Type': 'application/json' },
    responseBody: { format: 'json', body: { token: '[redacted]', result: 'ok' } },
  });
  assert.deepEqual(crossOrigin.details, entry.details);
  assert.equal(logs.read(tabId, { ...query, detail: false }).entries[0].details, undefined);
  await logs.stop(tabId);
});

test('a diagnostic sample shares the running log’s Runtime and Network domains', async () => {
  const { api, calls, emit } = fakeChrome((method, emitEvent) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-1', url: origin + '/' } } };
    if (method === 'Runtime.enable') emitEvent('Runtime.executionContextCreated', context(1));
  });
  const { getAllFrames: getFrames } = api.webNavigation;
  api.webNavigation.onCommitted = eventSource();
  const target = { ...scope, getFrames };
  const logs = createPageLog(api);
  await logs.start(target);
  await logs.read(tabId, { kind: 'network', origin, detail: true });
  const before = calls.filter(([method]) => method === 'Network.enable').length;
  const collecting = collectDiagnostics(api, { ...target, durationMs: 250 });
  await new Promise((resolve) => setImmediate(resolve));
  emit('Runtime.consoleAPICalled', log('shared console event', { timestamp: Date.now() }));
  const sample = await collecting;
  assert.deepEqual(sample.console.levels, { log: 1 });
  assert.equal(logs.read(tabId, { kind: 'console', origin }).entries[0].text, 'shared console event');
  assert.equal(calls.filter(([method]) => method === 'Runtime.enable').length, 1);
  assert.equal(calls.filter(([method]) => method === 'Network.enable').length, before);
  await logs.stop(tabId);
});

test('detailed logging uses each child target session and removes its observers on detach', async () => {
  const { api, emit, calls } = fakeChrome((method, _emit, { target: { sessionId } }) => {
    if (method === 'Network.enable' && sessionId === 'vanished') throw new Error('Target closed');
    if (method === 'Network.getResponseBody') return { body: JSON.stringify({ sessionId }) };
  });
  const logs = createPageLog(api);
  await logs.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  emit('Target.attachedToTarget', { sessionId: 'ignored' });
  const query = { origin, kind: 'network', detail: true };
  await logs.read(tabId, query);
  emit('Target.attachedToTarget', { sessionId: 'frame', targetInfo: { targetId: 'frame', type: 'iframe' } });
  await new Promise((resolve) => setImmediate(resolve));
  emit('Target.attachedToTarget', { sessionId: 'nested', targetInfo: { targetId: 'nested', type: 'worker' } }, 'frame');
  emit('Target.attachedToTarget', { sessionId: 'vanished', targetInfo: { targetId: 'vanished', type: 'worker' } });
  await new Promise((resolve) => setImmediate(resolve));
  const emitRequest = (sessionId) => {
    const started = request('same-id', {
      documentURL: foreign + '/frame',
      request: { url: foreign + '/body', headers: { 'Content-Type': 'application/json' } },
    });
    emit('Network.requestWillBeSent', started, sessionId);
    emit(
      'Network.responseReceived',
      { ...started, response: { headers: { 'Content-Type': 'application/json' } } },
      sessionId,
    );
    emit('Network.loadingFinished', started, sessionId);
  };
  emit('Runtime.executionContextCreated', context(1), 'frame');
  emitRequest('frame');
  emitRequest('nested');
  emitRequest('vanished');
  emit('Target.detachedFromTarget', { sessionId: 'frame' });
  emitRequest('frame');
  await new Promise((resolve) => setImmediate(resolve));
  const { entries } = await logs.read(tabId, query);
  assert.deepEqual(
    entries.map(({ details }) => details.responseBody.body),
    [{ sessionId: 'frame' }, { sessionId: 'nested' }],
  );
  const sibling = await acquireDebugger(api, { tabId, kind: 'watch' });
  await logs.stop(tabId);
  assert.ok(calls.some(([method, args]) => method === 'Target.setAutoAttach' && !args.autoAttach));
  await sibling.close();
});

test('detailed logging can retry a failed browser attachment', async () => {
  let failures = 0;
  const { api } = fakeChrome((method) => {
    if (method === 'Target.setAutoAttach' && failures++ === 0) throw new Error('Temporary browser error');
  });
  const logs = createPageLog(api);
  await logs.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  const query = { origin, kind: 'network', detail: true };
  await Promise.all([
    assert.rejects(logs.read(tabId, query), /Temporary browser error/),
    assert.rejects(logs.read(tabId, query), /Temporary browser error/),
  ]);
  assert.equal(failures, 1, 'concurrent reads share one debugger setup');
  assert.equal((await logs.read(tabId, query)).tracking, true);
  await logs.stop(tabId);
});

test('stopping a shared log startup cancels both reads while an operation stays attached', async () => {
  const enabled = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const { api, methods } = fakeChrome((method) => {
    if (method === 'Network.enable') {
      enabled.resolve();
      return pending.promise;
    }
  });
  const logs = createPageLog(api);
  const target = { ...scope, getFrames: api.webNavigation.getAllFrames };
  const first = logs.start(target);
  await enabled.promise;
  const second = logs.start(target);
  assert.equal(logs.tracking(tabId), false);
  const operation = await acquireDebugger(api, { tabId, kind: 'operation' });
  const rejected = Promise.all([
    assert.rejects(first, /tracking stopped during startup/),
    assert.rejects(second, /tracking stopped during startup/),
  ]);
  const stopped = logs.stop(tabId);
  pending.resolve();
  await rejected;
  await stopped;
  assert.deepEqual(methods(), [
    'attach',
    'Runtime.enable',
    'Page.getFrameTree',
    'Network.enable',
    'Runtime.releaseObjectGroup',
    'Runtime.disable',
    'Network.disable',
  ]);
  await operation.close();
});
test('diagnostics release their domains when only recording remains', async () => {
  const { api, methods } = fakeChrome((method) =>
    method === 'Page.getFrameTree' ? { frameTree: { frame: { id: 'root', url: origin + '/' } } } : undefined,
  );
  api.webNavigation.onCommitted = eventSource();
  const recording = await acquireDebugger(api, { tabId, kind: 'recording' });
  await collectDiagnostics(api, { ...scope, durationMs: 250 });
  assert.deepEqual(methods().slice(-2), ['Runtime.disable', 'Network.disable']);
  await recording.close();
});
test('failed worker responses have a target origin and a terminal body status', async () => {
  const { api, emit } = fakeChrome();
  const logs = createPageLog(api);
  await logs.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  const query = { kind: 'network', origin, detail: true };
  await logs.read(tabId, query);
  emit('Target.attachedToTarget', {
    sessionId: 'worker',
    targetInfo: { targetId: 'worker', type: 'worker', url: origin + '/worker.js' },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const started = request('failed', { documentURL: '', request: { url: origin + '/data', headers: {} } });
  emit('Network.requestWillBeSent', started, 'worker');
  emit('Network.responseReceived', { ...started, response: { headers: {} } }, 'worker');
  emit('Network.loadingFailed', started, 'worker');
  assert.deepEqual((await logs.read(tabId, query)).entries[0].details.responseBody, { unavailable: 'request failed' });
  await logs.stop(tabId);
});

test('cancelling either caller leaves the shared debugger startup available to the other', async () => {
  for (const cancelled of [0, 1]) {
    const enabled = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const { api, methods } = fakeChrome((method) => {
      if (method === 'Network.enable') {
        enabled.resolve();
        return pending.promise;
      }
    });
    const logs = createPageLog(api);
    const controllers = [new AbortController(), new AbortController()];
    const start = ({ signal }) => logs.start({ ...scope, getFrames: api.webNavigation.getAllFrames, signal });
    const first = start(controllers[0]);
    await enabled.promise;
    const calls = [first, start(controllers[1])];
    controllers[cancelled].abort(new Error('Read cancelled'));
    await assert.rejects(calls[cancelled], /Read cancelled/);
    pending.resolve();
    assert.equal((await calls[1 - cancelled]).tracking, true);
    assert.equal(logs.tracking(tabId), true);
    assert.equal(methods().filter((name) => name === 'attach').length, 1);
    await logs.stop(tabId);
  }
});

test('a fresh start waits for cancelled attachment cleanup', async () => {
  const { api, methods } = fakeChrome();
  const logs = createPageLog(api);
  const target = { ...scope, getFrames: api.webNavigation.getAllFrames };
  const cancel = new AbortController();
  const first = logs.start({ ...target, signal: cancel.signal });
  cancel.abort(new Error('Old read'));
  const second = logs.start(target);
  await assert.rejects(first, /Old read/);
  assert.equal((await second).tracking, true);
  await logs.stop(tabId);
  assert.equal(methods().at(-1), 'detach');
});

test('a detailed network read reports partial child coverage but retains root requests', async () => {
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Target.setAutoAttach') throw new Error('Invalid parameters');
  });
  const logs = createPageLog(api);
  await logs.start({ ...scope, getFrames: api.webNavigation.getAllFrames });
  const query = { origin, kind: 'network', detail: true };
  assert.equal((await logs.read(tabId, query)).childTargetCoverage, 'partial');
  emit('Network.requestWillBeSent', request('root', { request: { url: origin + '/root', headers: {} } }));
  assert.equal(logs.read(tabId, query).entries[0].url, origin + '/root');
  await logs.stop(tabId);
});

test('Chrome recovers the shared debugger if a routed command and its fallback both fail', async () => {
  const retired = Promise.withResolvers();
  const reports = [];
  const { api, emit, methods } = fakeChrome((method) => {
    if (method === 'Fetch.fulfillRequest' || method === 'Fetch.continueRequest') throw new Error('decision rejected');
  });
  api.debugger.detach = async () => retired.resolve();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const dispose = await devtools.openNetworkRoutes({
    tabId,
    signal: new AbortController().signal,
    newId: () => 'rule',
    report: (kinds) => reports.push(kinds),
  });
  devtools
    .networkRoutes(tabId)
    .add({ url: origin + '/*', action: 'fulfill', response: { status: 200, bytes: new Uint8Array(), headers: [] } });
  const paused = { requestId: 'paused', request: { method: 'GET', url: origin + '/fixture' } };
  emit('Fetch.requestPaused', paused);
  emit('Fetch.requestPaused', paused);
  await retired.promise;
  await new Promise(setImmediate);
  assert.equal(methods().filter((method) => method === 'Fetch.fulfillRequest').length, 1);
  assert.equal(methods().filter((method) => method === 'Fetch.continueRequest').length, 1);
  assert.equal(devtools.tracking(tabId), false);
  assert.deepEqual(reports, [['routes'], ['log', 'routes']]);
  await dispose();
});

test('Chrome keeps routes, activity and emulation after cancelled requests and a missing child session', async () => {
  const failed = Promise.withResolvers();
  const { api, emit, methods } = fakeChrome((method, _emit, { params, target }) => {
    if (method === 'Fetch.disable' && target.sessionId === 'child') throw new Error('Target closed.');
    if (method === 'Fetch.failRequest' && params.requestId === 'fallback')
      throw new Error('Blocking became unavailable');
    if (method !== 'Fetch.continueRequest') return;
    if (params.requestId === 'cancelled') throw new Error('Invalid InterceptionId.');
    if (params.requestId === 'fallback') throw 'Invalid InterceptionId.';
    if (params.requestId === 'failed') return failed.promise;
    if (target.sessionId === 'child') throw new Error('Session with given id not found.');
  });
  const { devtools, emulation } = createChromePorts(api);
  const signal = new AbortController().signal;
  await devtools.startLog(scope);
  const settings = await emulation.open({ tabId, signal });
  await settings.value.set({ timezone: 'Europe/Paris' });
  const dispose = await devtools.openNetworkRoutes({ tabId, signal, newId: () => 'rule', report: assert.fail });
  const routes = devtools.networkRoutes(tabId);
  routes.add({ url: origin + '/fixture', action: 'block' });
  emit('Target.attachedToTarget', { sessionId: 'child', targetInfo: { type: 'iframe', targetId: 'child' } });
  await new Promise(setImmediate);
  emit('Fetch.requestPaused', { requestId: 'cancelled' });
  emit('Fetch.requestPaused', { requestId: 'failed', networkId: 'failed-network' });
  emit('Network.loadingFailed', { requestId: 'failed-network' });
  failed.reject(new Error('Chrome already failed this request'));
  emit('Fetch.requestPaused', { requestId: 'child-request' }, 'child');
  emit('Fetch.requestPaused', { requestId: 'fallback', request: { method: 'GET', url: origin + '/fixture' } });
  emit('Fetch.requestPaused', { requestId: 'next', request: { method: 'GET', url: origin + '/fixture' } });
  await new Promise(setImmediate);
  assert.equal(devtools.tracking(tabId), true);
  assert.equal(devtools.networkRoutes(tabId), routes);
  assert.equal(emulation.current(tabId).status().timezone, 'Europe/Paris');
  assert.equal(routes.list()[0].hits, 1);
  assert.ok(!methods().includes('detach'));
  await dispose();
  assert.ok(!methods().includes('detach'), 'a closed child session does not reset the root');
  await settings.dispose();
  await devtools.stopLog(tabId);
});

test('a self-stopped route retires its rules when Fetch disables after a refused recovery', async () => {
  const disabled = Promise.withResolvers();
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Fetch.continueRequest') throw new Error('Continue rejected');
    if (method === 'Fetch.disable') disabled.resolve();
  });
  api.debugger.detach = async () => {
    throw new Error('Recovery refused');
  };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const reports = [];
  const target = {
    tabId,
    signal: new AbortController().signal,
    newId: () => 'rule',
    report: (kinds) => reports.push(kinds),
  };
  await devtools.openNetworkRoutes(target);
  const routes = devtools.networkRoutes(tabId);
  routes.add({ url: origin + '/fixture', action: 'block' });
  emit('Fetch.requestPaused', { requestId: 'unmatched' });
  await disabled.promise;
  await new Promise(setImmediate);
  assert.equal(devtools.networkRoutes(tabId), undefined);
  assert.deepEqual(routes.list(), []);
  assert.deepEqual(reports, [['routes']]);
  assert.equal(devtools.tracking(tabId), true);
  const dispose = await devtools.openNetworkRoutes(target);
  await dispose();
  await devtools.stopLog(tabId);
});

test('a rejected pass-through decision triggers Chrome recovery even when no rule matched', async () => {
  const retired = Promise.withResolvers();
  let disables = 0;
  let recoveries = 0;
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Fetch.continueRequest') throw new Error('Continue rejected');
    if (method === 'Fetch.disable' && ++disables === 1) throw new Error('Fetch is transitioning');
  });
  api.debugger.detach = async () => {
    if (++recoveries === 1) throw new Error('Debugger is transitioning');
    retired.resolve();
  };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const stop = await devtools.openNetworkRoutes({ tabId, signal: new AbortController().signal, newId: () => 'rule' });
  emit('Fetch.requestPaused', { requestId: 'unmatched' });
  await retired.promise;
  await stop();
  assert.equal(devtools.tracking(tabId), false);
  assert.equal(recoveries, 2);
});

test('Chrome keeps continuing newly paused requests during a refused Fetch disable and detach', async () => {
  const attempted = Promise.withResolvers();
  const allow = Promise.withResolvers();
  const { api, emit, calls } = fakeChrome((method) => {
    if (method === 'Fetch.disable') throw new Error('disable refused');
  });
  api.debugger.detach = async () => {
    attempted.resolve();
    await allow.promise;
  };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const dispose = await devtools.openNetworkRoutes({
    tabId,
    signal: new AbortController().signal,
    newId: () => 'rule',
  });
  const closing = dispose();
  await attempted.promise;
  emit('Fetch.requestPaused', { requestId: 'pass-through' });
  assert.ok(
    calls.some(([method, params]) => method === 'Fetch.continueRequest' && params.requestId === 'pass-through'),
  );
  allow.resolve();
  await closing;
  assert.equal(devtools.tracking(tabId), false);
});

test('a failed debugger recovery retries Fetch cleanup without dropping the activity tracker', async () => {
  let disables = 0;
  let detachAttempts = 0;
  const { api } = fakeChrome((method) => {
    if (method === 'Fetch.disable' && ++disables === 1) throw new Error('renderer is transitioning');
  });
  api.debugger.detach = async () => {
    if (++detachAttempts === 1) throw new Error('renderer is transitioning');
  };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const dispose = await devtools.openNetworkRoutes({
    tabId,
    signal: new AbortController().signal,
    newId: () => 'rule',
  });
  await dispose();
  assert.equal(disables, 2);
  assert.equal(devtools.networkRoutes(tabId), undefined);
  assert.equal(devtools.tracking(tabId), true);
  await devtools.stopLog(tabId);
});

test('a foreign frame does not hold up route disposal and the old listener keeps continuing traffic', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const attempted = Promise.withResolvers();
  const restriction = 'Cannot access a chrome-extension:// URL of different extension';
  let restricted = true;
  const { api, calls, emit, onDetach } = fakeChrome((method) => {
    if (method === 'Fetch.disable' && restricted) throw new Error(restriction);
  });
  t.after(() => onDetach.emit({ tabId }));
  api.debugger.detach = async () => {
    if (!restricted) return;
    attempted.resolve();
    throw new Error(restriction);
  };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const dispose = await devtools.openNetworkRoutes({
    tabId,
    signal: new AbortController().signal,
    newId: () => 'rule',
  });
  const closing = dispose();
  await attempted.promise;
  await new Promise(setImmediate);
  // Advance the graceful teardown window without making the unit test wait for the browser's transition.
  t.mock.timers.tick(3000);
  await closing;
  emit('Fetch.requestPaused', { requestId: 'late-pass-through' });
  assert.ok(
    calls.some(([method, params]) => method === 'Fetch.continueRequest' && params.requestId === 'late-pass-through'),
  );
  await assert.rejects(acquireDebugger(api, { tabId, kind: 'emulation' }), /Another extension has a frame/);
  restricted = false;
  onDetach.emit({ tabId });
  t.mock.timers.tick(100);
  await new Promise(setImmediate);
  const lease = await acquireDebugger(api, { tabId, kind: 'emulation' });
  await lease.close();
  await devtools.stopLog(tabId);
});

test('an unanswered Fetch disable finishes the grant cleanup before the browser replies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const entered = Promise.withResolvers();
  const disabling = Promise.withResolvers();
  const { api } = fakeChrome((method) => {
    if (method === 'Fetch.disable') {
      entered.resolve();
      return disabling.promise;
    }
  });
  t.after(() => disabling.resolve());
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const stop = await devtools.openNetworkRoutes({ tabId, signal: new AbortController().signal, newId: () => 'rule' });
  const closing = stop();
  await entered.promise;
  // Allow the new grant to continue even when this command has produced no error to explain.
  t.mock.timers.tick(3000);
  await closing;
  await assert.rejects(acquireDebugger(api, { tabId, kind: 'emulation' }), /still restoring intercepted requests/);
  disabling.resolve();
  await new Promise(setImmediate);
  const lease = await acquireDebugger(api, { tabId, kind: 'emulation' });
  await lease.close();
  await devtools.stopLog(tabId);
});

test('a child-frame route records its action and releases the interceptor when the child detaches', async () => {
  const commands = [];
  const { api, emit } = fakeChrome((method, _emit, { target }) => {
    commands.push({ method, target });
    if (method === 'Fetch.enable' && target.sessionId === 'refused') throw new Error('Interception unavailable');
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const dispose = await devtools.openNetworkRoutes({
    tabId,
    signal: new AbortController().signal,
    newId: () => 'frame-rule',
  });
  devtools.networkRoutes(tabId).add({ url: foreign + '/*', action: 'block' });
  emit('Target.attachedToTarget', { sessionId: 'refused', targetInfo: { type: 'iframe', targetId: 'refused' } });
  const sessionId = 'child';
  emit('Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: sessionId, url: foreign } });
  await new Promise(setImmediate);
  const traffic = request('inner-request', { documentURL: foreign, request: { method: 'GET', url: foreign + '/api' } });
  emit('Network.requestWillBeSent', traffic, sessionId);
  emit(
    'Fetch.requestPaused',
    { requestId: 'paused-child', networkId: traffic.requestId, request: traffic.request },
    sessionId,
  );
  await new Promise(setImmediate);
  assert.ok(commands.some(({ method, target }) => method === 'Fetch.failRequest' && target.sessionId === sessionId));
  assert.ok(commands.some(({ method, target }) => method === 'Fetch.disable' && target.sessionId === 'refused'));
  const [entry] = await devtools.networkRecords(tabId, {});
  assert.equal(entry.route.routeId, 'frame-rule');
  emit('Target.detachedFromTarget', { sessionId });
  await dispose();
  await devtools.stopLog(tabId);
});

test('a worker without the Fetch domain does not detach the shared debugger', async () => {
  const { api, emit, methods } = fakeChrome((method, _emit, { target }) => {
    if (target.sessionId !== 'worker') return;
    if (method === 'Fetch.enable' || method === 'Fetch.disable') throw new Error(`'${method}' wasn't found`);
  });
  const { devtools, emulation } = createChromePorts(api);
  const signal = new AbortController().signal;
  await devtools.startLog(scope);
  const settings = await emulation.open({ tabId, signal });
  await settings.value.set({ timezone: 'Europe/Paris' });
  const dispose = await devtools.openNetworkRoutes({ tabId, signal, newId: () => 'rule', report: assert.fail });
  const routes = devtools.networkRoutes(tabId);
  routes.add({ url: origin + '/fixture', action: 'block' });
  emit('Target.attachedToTarget', { sessionId: 'worker', targetInfo: { type: 'worker', targetId: 'worker' } });
  await new Promise(setImmediate);
  emit('Fetch.requestPaused', { requestId: 'page', request: { method: 'GET', url: origin + '/fixture' } });
  await new Promise(setImmediate);
  assert.ok(!methods().includes('detach'));
  assert.equal(devtools.tracking(tabId), true);
  assert.equal(emulation.current(tabId).status().timezone, 'Europe/Paris');
  assert.equal(devtools.networkRoutes(tabId), routes);
  assert.equal(routes.list()[0].hits, 1);
  await dispose();
  assert.ok(!methods().includes('detach'));
  await settings.dispose();
  await devtools.stopLog(tabId);
});

test('a Fetch not enabled decision error is ignored during close and recovers while open', async () => {
  const disabling = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const { api, emit, methods } = fakeChrome((method) => {
    if (method === 'Fetch.disable') {
      entered.resolve();
      return disabling.promise;
    }
    if (method === 'Fetch.continueRequest') throw new Error('Fetch domain is not enabled');
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const reports = [];
  const target = {
    tabId,
    signal: new AbortController().signal,
    newId: () => 'rule',
    report: (kinds) => reports.push(kinds),
  };
  const dispose = await devtools.openNetworkRoutes(target);
  const closing = dispose();
  await entered.promise;
  emit('Fetch.requestPaused', { requestId: 'late' });
  await new Promise(setImmediate);
  disabling.resolve();
  await closing;
  assert.ok(methods().includes('Fetch.continueRequest'));
  assert.deepEqual(reports, []);
  assert.ok(!methods().includes('detach'));
  assert.equal(devtools.tracking(tabId), true);
  const stop = await devtools.openNetworkRoutes(target);
  emit('Fetch.requestPaused', { requestId: 'open' });
  await new Promise(setImmediate);
  await stop();
  assert.deepEqual(reports[0], ['routes']);
  assert.ok(methods().includes('detach'));
  assert.equal(devtools.tracking(tabId), false);
});

test('concurrent service-worker reads share the exact-document probe and one console observer', async () => {
  const scriptUrl = origin + '/controlled.js';
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Runtime.getProperties')
      return { result: [{ name: 'password', enumerable: true, value: { type: 'string', value: 'worker-secret' } }] };
  });
  const probes = [];
  api.scripting = {
    async executeScript({ target, func, args }) {
      probes.push({ target, func: func.name, args });
      return [{ documentId: 'doc', result: { scriptUrl } }];
    },
  };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  await Promise.all([devtools.startWorkerLog(tabId), devtools.startWorkerLog(tabId)]);
  assert.deepEqual(probes, [{ target: { tabId, documentIds: ['doc'] }, func: 'controlledWorker', args: [{ origin }] }]);
  const sessionId = 'worker';
  emit('Target.attachedToTarget', {
    sessionId,
    targetInfo: { type: 'service_worker', targetId: sessionId, url: scriptUrl },
  });
  await new Promise(setImmediate);
  emit('Runtime.consoleAPICalled', log('worker event'), sessionId);
  emit('Runtime.exceptionThrown', { timestamp: 1001, exceptionDetails: { text: 'worker error' } }, sessionId);
  emit('Runtime.exceptionThrown', { timestamp: 1002 }, sessionId);
  emit('Runtime.consoleAPICalled', { type: 'info', timestamp: 1003 }, sessionId);
  emit(
    'Runtime.consoleAPICalled',
    { type: 'debug', timestamp: 1004, args: [{ type: 'object', objectId: 'child-value' }] },
    sessionId,
  );
  await new Promise(setImmediate);
  const result = await devtools.readLog(tabId, { kind: 'console', source: 'service_worker', cursor: true, after: 0 });
  assert.deepEqual(
    result.entries.map(({ text, source }) => [text, source]),
    [
      ['worker event', 'service_worker'],
      ['worker error', 'service_worker'],
      ['Uncaught', 'service_worker'],
      ['', 'service_worker'],
      ['{"password":"[redacted]"}', 'service_worker'],
    ],
  );
  devtools.navigationCommitted({ tabId, frameId: 0, url: origin + '/next' });
  await devtools.stopLog(tabId);
});

test('a refused target watch leaves the console usable and permits retrying worker observation', async () => {
  let refused = true;
  const { api } = fakeChrome((method) => {
    if (method === 'Target.setAutoAttach' && refused) throw new Error('Temporary worker failure');
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  await assert.rejects(devtools.startWorkerLog(tabId), /Temporary worker failure/);
  assert.equal(devtools.tracking(tabId), true);
  refused = false;
  assert.equal((await devtools.startWorkerLog(tabId)).coverage, 'unavailable');
  await devtools.stopLog(tabId);
});

test('stopping the log during worker watch attachment prevents a late page probe', async () => {
  const ready = Promise.withResolvers();
  const attached = Promise.withResolvers();
  const { api, methods } = fakeChrome((method) => {
    if (method === 'Target.setAutoAttach' && !methods().includes('Runtime.releaseObjectGroup')) {
      attached.resolve();
      return ready.promise;
    }
  });
  api.scripting = { executeScript: async () => assert.fail('worker observation was already stopped') };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const worker = assert.rejects(devtools.startWorkerLog(tabId), /tracking stopped/);
  await attached.promise;
  const stopped = devtools.stopLog(tabId);
  ready.resolve();
  await Promise.all([worker, stopped]);
  assert.equal(devtools.tracking(tabId), false);
});

test('Chrome logpoint observations go to the console feed with their public ID and share generation', async () => {
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Debugger.setBreakpointByUrl') return { breakpointId: 'vendor', locations: [] };
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog({ ...scope, newId: () => 'generation' });
  const { value, dispose } = await devtools.openLogpoints({
    tabId,
    signal: new AbortController().signal,
    newId: () => 'point',
  });
  assert.equal(devtools.logpoints(tabId), value);
  await value.set({ url: origin + '/fixture.js', line: 1, message: 'observe' });
  const events = [];
  devtools.consoleFeed(tabId).subscribe({ emit: (entry) => events.push(entry) });
  emit('Runtime.executionContextCreated', context(1));
  emit(
    'Runtime.consoleAPICalled',
    log('', { type: 'debug', args: ['generation', 'point', 'observe'].map((value) => ({ type: 'string', value })) }),
  );
  assert.equal(events[0].entry.logpointId, 'point');
  assert.equal(events[0].entry.text, 'observe');
  const [entry] = devtools.readLog(tabId, { kind: 'console', origin }).entries;
  assert.equal(entry.source, 'logpoint');
  await dispose();
  assert.equal(devtools.logpoints(tabId), undefined);
  await devtools.stopLog(tabId);
});

test('Chrome associates an early document redirect with the main document while retaining subframe attribution', async () => {
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame' } } };
  });
  let number = 0;
  const first = origin + '/first';
  const next = origin + '/next';
  const { devtools } = createChromePorts(api);
  await devtools.startLog({ ...scope, href: first, newId: () => String(++number) });
  const entry = (id, url, frameId) => request(id, { request: { url, method: 'GET' }, frameId, type: 'Document' });
  emit('Network.requestWillBeSent', entry('sub', origin + '/iframe', 'subframe'));
  emit('Network.requestWillBeSent', entry('navigation', origin + '/redirect', 'main-frame'));
  emit('Network.requestWillBeSent', {
    ...entry('navigation', next, 'main-frame'),
    redirectResponse: { status: 302, headers: { Location: next } },
  });
  devtools.navigationCommitted({ tabId: tabId + 1, frameId: 0, url: origin + '/elsewhere' });
  devtools.navigationCommitted({ tabId, frameId: 3, url: origin + '/iframe' });
  devtools.navigationCommitted({ tabId, frameId: 0, url: next, timeStamp: 1500 });
  const [subframe, hop, final] = await devtools.networkRecords(tabId, {});
  assert.equal(subframe.page.title, first);
  assert.equal(hop.page.title, next);
  assert.equal(final.page.id, hop.page.id);
  assert.equal(final.redirectFrom, hop.requestId);
  await devtools.stopLog(tabId);
});

test('a redirect preserves an outstanding upload read and separately applies reordered header envelopes', async () => {
  const upload = Promise.withResolvers();
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Network.getRequestPostData') return upload.promise;
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  await devtools.readLog(tabId, { kind: 'network', origin, detail: true });
  const requestId = 'redirect';
  const defaultRequest = request(requestId).request;
  const headers = { 'Content-Type': 'application/json' };
  emit(
    'Network.requestWillBeSent',
    request(requestId, { wallTime: 2, request: { ...defaultRequest, headers, hasPostData: true } }),
  );
  emit('Network.requestWillBeSentExtraInfo', { requestId, headers: { 'X-Hop': 'first' } });
  emit('Network.responseReceivedExtraInfo', { requestId, headers: { Location: '/next?token=hidden' } });
  emit(
    'Network.requestWillBeSent',
    request(requestId, {
      request: { ...defaultRequest, url: origin + '/next' },
      redirectHasExtraInfo: true,
      redirectResponse: { status: 303, headers: { Location: '/next?token=hidden' } },
    }),
  );
  emit('Network.responseReceived', { requestId, hasExtraInfo: true, response: { status: 200 } });
  emit('Network.responseReceivedExtraInfo', { requestId, headers: { 'X-Hop': 'second' } });
  const reading = devtools.networkRecords(tabId, {});
  upload.resolve({ postData: '{"password":"dummy","value":3}' });
  const [first, second] = await reading;
  assert.equal(first.timing.startedAt, '1970-01-01T00:00:02.000Z');
  assert.deepEqual(first.requestBody.body, { password: '[redacted]', value: 3 });
  assert.equal(first.requestHeaders[0].value, 'first');
  assert.equal(second.responseHeaders[0].value, 'second');
  await devtools.stopLog(tabId);
});

test('a route is recorded when interception arrives before the corresponding Network event', async () => {
  const decision = Promise.withResolvers();
  const { api, emit } = fakeChrome((method) => {
    if (method === 'Fetch.failRequest') return decision.promise;
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const stop = await devtools.openNetworkRoutes({ tabId, signal: new AbortController().signal, newId: () => 'block' });
  devtools.networkRoutes(tabId).add({ url: origin + '/*', action: 'block' });
  const intercept = (networkId) =>
    emit('Fetch.requestPaused', {
      requestId: 'paused-' + networkId,
      networkId,
      request: request(networkId).request,
    });
  intercept('during');
  emit('Network.requestWillBeSent', request('during'));
  decision.resolve();
  intercept('after');
  await new Promise(setImmediate);
  emit('Network.requestWillBeSent', request('after'));
  const entries = await devtools.networkRecords(tabId, {});
  assert.deepEqual(
    entries.map(({ route }) => route.routeId),
    ['block', 'block'],
  );
  await stop();
  await devtools.stopLog(tabId);
});

test('Chrome bounds applied-rule metadata when corresponding Network events never arrive', async () => {
  const { api, emit } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const stop = await devtools.openNetworkRoutes({ tabId, signal: new AbortController().signal, newId: () => 'rule' });
  devtools.networkRoutes(tabId).add({ url: origin + '/*', action: 'block' });
  for (let index = 0; index <= maxEntries; index++) {
    const networkId = String(index);
    emit('Fetch.requestPaused', { requestId: 'paused-' + networkId, networkId, request: request(networkId).request });
  }
  await new Promise(setImmediate);
  emit('Network.requestWillBeSent', request('0'));
  emit('Network.requestWillBeSent', request(String(maxEntries)));
  const entries = await devtools.networkRecords(tabId, {});
  assert.deepEqual(
    entries.map(({ route }) => route?.routeId),
    [undefined, 'rule'],
  );
  await stop();
  await devtools.stopLog(tabId);
});

test('stopping console tracking closes its lease even if the logpoint domain fails to disable', async () => {
  const { api, methods } = fakeChrome((method) => {
    if (method === 'Debugger.disable') throw new Error('cannot disable debugger');
  });
  let attempts = 0;
  api.debugger.detach = async () => {
    if (++attempts === 1) throw new Error('temporary detach failure');
  };
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  await devtools.openLogpoints({ tabId, signal: new AbortController().signal, newId: () => 'point' });
  await devtools.stopLog(tabId);
  assert.equal(devtools.tracking(tabId), false);
  assert.ok(methods().includes('Runtime.disable'));
  assert.equal(attempts, 2);
});

test('Chrome routes block and fulfill before the origin or replace a response with its original status', async () => {
  const { api, emit, calls } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  let counter = 0;
  const dispose = await devtools.openNetworkRoutes({
    tabId,
    signal: new AbortController().signal,
    newId: () => `rule-${++counter}`,
  });
  const rules = devtools.networkRoutes(tabId);
  rules.add({ url: origin + '/blocked', action: 'block' });
  rules.add({
    url: origin + '/mocked',
    action: 'fulfill',
    response: {
      status: 201,
      bytes: new TextEncoder().encode('first'),
      headers: [],
      statusText: 'Created',
    },
  });
  rules.add({
    url: origin + '/changed',
    action: 'replaceBody',
    response: {
      status: 200,
      bytes: new TextEncoder().encode('second'),
      headers: [{ name: 'X-Result', value: 'new' }],
    },
  });
  for (const path of ['blocked', 'mocked', 'changed', 'unmatched']) {
    const network = request(path);
    emit('Network.requestWillBeSent', network);
    const event = { requestId: 'paused-' + path, networkId: path, request: network.request, resourceType: 'Fetch' };
    if (path === 'changed') {
      emit('Fetch.requestPaused', event);
      emit('Fetch.requestPaused', {
        ...event,
        responseStatusCode: 202,
        responseStatusText: 'Accepted',
        responseHeaders: [
          { name: 'Content-Length', value: '30' },
          { name: 'X-Original', value: 'yes' },
        ],
      });
    } else emit('Fetch.requestPaused', event);
  }
  await new Promise(setImmediate);
  assert.ok(calls.some(([method, params]) => method === 'Fetch.failRequest' && params.requestId === 'paused-blocked'));
  assert.equal(
    calls.find(([method, params]) => method === 'Fetch.fulfillRequest' && params.responseCode === 201)[1].body,
    'Zmlyc3Q=',
  );
  const changed = calls.find(([method, params]) => method === 'Fetch.fulfillRequest' && params.responseCode === 202)[1];
  assert.deepEqual(changed.responseHeaders, [
    { name: 'X-Original', value: 'yes' },
    { name: 'X-Result', value: 'new' },
  ]);
  assert.equal(changed.body, 'c2Vjb25k');
  const result = await devtools.networkRecords(tabId, {});
  assert.deepEqual(
    result.map(({ route }) => route?.action),
    ['block', 'fulfill', 'replaceBody', undefined],
  );
  assert.deepEqual(
    rules.list().map(({ hits }) => hits),
    [1, 1, 1],
  );
  await dispose();
  await devtools.stopLog(tabId);
});

test('Chrome accepts bodyless fixture responses and passes through failed and inapplicable response stages', async () => {
  const { api, emit, calls } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  let count = 0;
  const stop = await devtools.openNetworkRoutes({
    tabId,
    signal: new AbortController().signal,
    newId: () => String(++count),
  });
  const rules = devtools.networkRoutes(tabId);
  const url = origin + '/head';
  const response = { bytes: new Uint8Array(), status: 200, headers: [] };
  rules.add({ url, action: 'fulfill', method: 'HEAD', response });
  rules.add({ url: origin + '/body', action: 'replaceBody', response });
  emit('Fetch.requestPaused', { requestId: 'no-request-fields' });
  emit('Fetch.requestPaused', { requestId: 'head', request: { url, method: 'HEAD' } });
  emit('Fetch.requestPaused', {
    requestId: 'failed',
    request: { url: origin + '/body', method: 'GET' },
    responseErrorReason: 'ConnectionClosed',
  });
  emit('Fetch.requestPaused', {
    requestId: 'bodyless',
    request: { url: origin + '/body', method: 'GET' },
    responseStatusCode: 204,
  });
  await new Promise(setImmediate);
  const heads = calls.find(([method]) => method === 'Fetch.fulfillRequest');
  assert.equal(heads[1].body, '');
  const passed = calls.filter(([name]) => name === 'Fetch.continueRequest').map(([, args]) => args.requestId);
  assert.deepEqual(passed, ['no-request-fields', 'failed', 'bodyless']);
  await stop();
  await devtools.stopLog(tabId);
});

test('a refused Chrome interception startup leaves its shared activity log available', async () => {
  const { api, methods } = fakeChrome((method) => {
    if (method === 'Fetch.enable') throw new Error('Chrome refused interception');
    if (method === 'Page.getFrameTree') throw new Error('The renderer is changing');
  });
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  const target = { tabId, signal: new AbortController().signal, newId: () => 'rule' };
  await assert.rejects(devtools.openNetworkRoutes(target), /refused interception/);
  assert.equal(devtools.networkRoutes(tabId), undefined);
  assert.ok(methods().includes('Fetch.disable'));
  assert.equal(devtools.tracking(tabId), true);
  await devtools.stopLog(tabId);
});
