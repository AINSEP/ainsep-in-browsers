import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createPageLog } from '../../../src/chrome/page-log.js';
import { createChromePorts } from '../../../src/chrome/ports.js';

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
      async sendCommand(_target, method, params) {
        calls.push([method, params]);
        return (await reply(method, emit, state)) ?? {};
      },
    },
  };
  function emit(method, params) {
    onEvent.emit({ tabId }, method, params);
  }
  const methods = () => calls.map(([method]) => method);
  return { api, calls, state, methods, emit, onEvent, onDetach };
}

const context = (id, contextOrigin = origin, isDefault = true) => ({
  context: { id, origin: contextOrigin, auxData: { isDefault, frameId: `frame-${id}` } },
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

test('tracking starts once, restarts Runtime and records replayed console messages from the shared site', async () => {
  const { api, calls, methods, onEvent, emit } = fakeChrome((method, emitEvent) => {
    if (method !== 'Runtime.enable') return;
    emitEvent('Runtime.executionContextCreated', context(1));
    emitEvent('Runtime.executionContextCreated', context(2, foreign));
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
  assert.deepEqual(methods(), ['attach', 'Runtime.disable', 'Runtime.enable', 'Network.enable']);
  assert.deepEqual(calls.at(-1)[1], { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 });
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
  ]);
  assert.equal(read.total, 7);
  assert.equal(read.truncated, false);
  assert.equal(Object.hasOwn(read, 'discarded'), false);
  assert.deepEqual(devtools.readLog(tabId, { origin: foreign, kind: 'console' }).entries, [
    { level: 'log', text: 'foreign', timestamp: 1008 },
  ]);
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
  assert.deepEqual(read(), [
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
  ]);
  assert.deepEqual(
    read({ urlPattern: 'third-party' }).map(({ url }) => url),
    [`${foreign}/pixel`],
  );
  assert.deepEqual(read({ urlPattern: 'THIRD' }), [], 'URL patterns are literal and case-sensitive');
  assert.deepEqual(
    devtools.readLog(tabId, { origin: foreign, kind: 'network' }).entries.map(({ url }) => url),
    [`${origin}/foreign-page`],
  );
  await devtools.stopLog(tabId);
});

test('buffers, pending requests, text and replies stay bounded', async () => {
  const { api, emit } = fakeChrome();
  const { devtools } = createChromePorts(api);
  await devtools.startLog(scope);
  emit('Runtime.executionContextCreated', context(1));
  for (let index = 0; index < 1005; index++)
    emit('Runtime.consoleAPICalled', log(`message ${index}`, { timestamp: 1000 + index }));
  const capped = devtools.readLog(tabId, { origin, kind: 'console', limit: 500 });
  assert.equal(capped.total, 1000, 'keep the newest thousand messages');
  assert.equal(capped.discarded, 5, 'report discarded older messages');
  assert.equal(capped.entries.at(-1).text, 'message 1004');
  assert.equal(capped.entries.length, 500);

  emit('Runtime.consoleAPICalled', log('x'.repeat(3000), { timestamp: 5000 }));
  const [long] = devtools.readLog(tabId, { origin, kind: 'console', limit: 1 }).entries;
  assert.equal(long.text.length, 2001, 'clip long text and mark the cut');
  assert.ok(long.text.endsWith('…'));
  for (let index = 0; index < 100; index++)
    emit('Runtime.consoleAPICalled', log('y'.repeat(3000), { timestamp: 6000 + index }));
  const budget = devtools.readLog(tabId, { origin, kind: 'console', limit: 500 });
  assert.equal(budget.truncated, true, 'the reply budget ends the read early');
  assert.ok(Buffer.byteLength(JSON.stringify(budget.entries)) <= 64 * 1024);

  emit('Network.requestWillBeSent', request('long', { request: { url: `${origin}/${'z'.repeat(2000)}` } }));
  for (let index = 0; index < 1001; index++) emit('Network.requestWillBeSent', request(`poll-${index}`));
  emit('Network.loadingFinished', { requestId: 'long', timestamp: 11 });
  const network = devtools.readLog(tabId, { origin, kind: 'network', urlPattern: 'zzz', limit: 1 }).entries;
  assert.deepEqual(network, [], 'the oldest entry left the full buffer');
  const [last] = devtools.readLog(tabId, { origin, kind: 'network', limit: 1 }).entries;
  assert.equal(last.url, `${origin}/poll-1000`);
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
