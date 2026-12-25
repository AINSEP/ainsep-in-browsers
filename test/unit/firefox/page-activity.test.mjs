import assert from 'node:assert/strict';
import test from 'node:test';
import { hookPageConsole, relayPageConsole } from '../../../src/core/page/console-hook.js';
import { createPageActivity } from '../../../src/firefox/page-activity.js';
import { createFirefoxPorts } from '../../../src/firefox/ports.js';

const tabId = 7;
const origin = 'https://fixture.test';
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

function fakeFirefox(inject = async () => [{ documentId: 'doc', frameId: 0, result: undefined }]) {
  // The Firefox ports add the active lifecycle that webNavigation omits; tests that call the activity directly need it.
  const state = { frames: [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: `${origin}/` }] };
  const injections = [];
  const webRequest = Object.fromEntries(
    [
      'onBeforeRequest',
      'onBeforeSendHeaders',
      'onHeadersReceived',
      'onBeforeRedirect',
      'onCompleted',
      'onErrorOccurred',
    ].map((name) => [name, eventSource()]),
  );
  const api = {
    runtime: { id: 'ainsep', onMessage: eventSource() },
    webNavigation: { getAllFrames: async () => state.frames, onCommitted: eventSource() },
    webRequest,
    scripting: {
      async executeScript(options) {
        injections.push(options);
        return inject(options, state);
      },
    },
  };
  const sender = (extra = {}) => ({ id: 'ainsep', frameId: 0, tab: { id: tabId }, url: `${origin}/page`, ...extra });
  const message = (entry) => ({ type: 'ainsep-console-entry', entry });
  return { api, state, injections, sender, message };
}

const read = (devtools, kind, query = {}) => devtools.readLog(tabId, { origin, kind, ...query });

test('Firefox starts tracking by watching requests and hooking the page console', async () => {
  const firefox = fakeFirefox();
  const { devtools } = createFirefoxPorts(firefox.api);
  const getAllFrames = test.mock.method(firefox.api.webNavigation, 'getAllFrames');
  assert.equal(devtools.tracking(tabId), false);
  const started = await devtools.startLog(scope);
  assert.equal(started.tracking, true);
  assert.equal(getAllFrames.mock.callCount(), 2, 'the document is checked before and after the hook');
  assert.deepEqual(await devtools.startLog(scope), started, 'a second start keeps the same log');
  assert.equal(devtools.tracking(tabId), true);
  const target = { tabId, documentIds: ['doc'] };
  assert.deepEqual(firefox.injections, [
    { target, injectImmediately: true, args: ['ainsep-console-entry', 'ainsep-console-entry'], func: relayPageConsole },
    {
      target,
      injectImmediately: true,
      args: ['ainsep-console-entry', true],
      world: 'MAIN',
      func: hookPageConsole,
    },
  ]);
  assert.equal(firefox.api.webRequest.onCompleted.size(), 1);
  assert.equal(firefox.api.runtime.onMessage.size(), 1);
  assert.equal(
    firefox.api.webNavigation.onCommitted.size(),
    0,
    'the background routes commits to this activity instance',
  );

  firefox.api.webRequest.onBeforeRequest.emit({
    requestId: '1',
    url: `${origin}/api`,
    method: 'GET',
    type: 'xmlhttprequest',
    documentUrl: `${origin}/page`,
    timeStamp: 5,
  });
  const [{ requestId, ...request }] = read(devtools, 'network').entries;
  assert.equal(typeof requestId, 'string');
  assert.deepEqual(request, { url: `${origin}/api`, method: 'GET', type: 'XHR' });

  await devtools.stopLog(tabId);
  await devtools.stopLog(tabId);
  assert.equal(devtools.tracking(tabId), false);
  assert.throws(() => read(devtools, 'console'), /tracking stopped/);
  assert.equal(firefox.api.webRequest.onCompleted.size(), 0);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  assert.equal(firefox.api.webNavigation.onCommitted.size(), 0);
});

test('console entries come only from the extension relay in the tracked top-level page', async () => {
  const firefox = fakeFirefox();
  const activity = createPageActivity(firefox.api, { now: () => 42 });
  await activity.start({ ...scope, getFrames: firefox.api.webNavigation.getAllFrames });
  const { sender, message } = firefox;
  const emit = (...args) => firefox.api.runtime.onMessage.emit(...args);
  emit(
    message({ level: 'warning', text: 'kept', url: `${origin}/app.js`, line: 3, timestamp: 9, exception: true }),
    sender(),
  );
  emit(
    message({ level: 'nonsense', text: 'x'.repeat(2500), url: 'u'.repeat(1500), line: 1.5, timestamp: 'later' }),
    sender(),
  );
  emit(message(null), sender());
  emit(message({ text: 'empty url', url: '' }), sender());
  emit({ type: 'other', entry: { text: 'wrong type' } }, sender());
  emit(undefined, sender());
  emit(message({ text: 'foreign' }), sender({ id: 'other-extension' }));
  emit(message({ text: 'frame' }), sender({ frameId: 3 }));
  emit(message({ text: 'other tab' }), sender({ tab: { id: 8 } }));
  emit(message({ text: 'no tab' }), sender({ tab: undefined }));
  emit(message({ text: 'no url' }), sender({ url: 'not a url' }));
  emit(message({ text: 'other site' }), sender({ url: 'https://other.test/' }));
  const entries = activity.read(tabId, { origin, kind: 'console' }).entries;
  assert.deepEqual(entries[0], {
    level: 'warning',
    exception: true,
    text: 'kept',
    url: `${origin}/app.js`,
    line: 3,
    timestamp: 9,
  });
  assert.deepEqual(
    { ...entries[1], text: entries[1].text.length, url: entries[1].url.length },
    { level: 'other', text: 2001, url: 1001, timestamp: 42 },
  );
  assert.deepEqual(entries[2], { level: 'other', text: '', timestamp: 42 });
  assert.deepEqual(entries[3], { level: 'other', text: 'empty url', timestamp: 42 });
  assert.equal(entries.length, 4);
  assert.equal(activity.read(tabId, { origin: 'https://other.test', kind: 'console' }).entries.length, 1);
});

test('later top-level pages of a tracked tab are hooked as soon as they commit', async () => {
  let fail = false;
  const firefox = fakeFirefox(async () => {
    if (fail) throw new Error('Missing host permission for the tab');
    return [];
  });
  const activity = createPageActivity(firefox.api);
  await activity.start({ ...scope, getFrames: firefox.api.webNavigation.getAllFrames });
  const commit = (details) => firefox.api.webNavigation.onCommitted.emit(details);
  commit({ tabId, frameId: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  commit({ tabId, frameId: 2 });
  commit({ tabId: 8, frameId: 0 });
  fail = true;
  commit({ tabId, frameId: 0 });
  await new Promise((resolve) => setImmediate(resolve));
  const later = firefox.injections.slice(2).map(({ target, world }) => ({ target, world }));
  assert.deepEqual(later, [
    { target: { tabId, frameIds: [0] }, world: undefined },
    { target: { tabId, frameIds: [0] }, world: 'MAIN' },
    { target: { tabId, frameIds: [0] }, world: undefined },
  ]);
});

test('a failed start forgets the tab and its listeners', async () => {
  const firefox = fakeFirefox(async () => {
    throw new Error('Missing host permission for the tab');
  });
  const activity = createPageActivity(firefox.api);
  const target = { ...scope, getFrames: firefox.api.webNavigation.getAllFrames };
  await assert.rejects(activity.start(target), /Missing host permission/);
  assert.equal(activity.tracking(tabId), false);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  assert.equal(firefox.api.webRequest.onBeforeRequest.size(), 0);

  const changed = fakeFirefox(async (_options, state) => {
    state.frames = [{ frameId: 0, documentId: 'next', documentLifecycle: 'active', url: `${origin}/` }];
    return [];
  });
  const next = createPageActivity(changed.api);
  await assert.rejects(
    next.start({ ...scope, getFrames: changed.api.webNavigation.getAllFrames }),
    /shared page changed/,
  );
  assert.equal(next.tracking(tabId), false);
});

test('two tracked tabs share the listeners until the last one stops', async () => {
  const firefox = fakeFirefox();
  const activity = createPageActivity(firefox.api);
  const getFrames = firefox.api.webNavigation.getAllFrames;
  await activity.start({ ...scope, getFrames });
  await activity.start({ ...scope, tabId: 8, getFrames });
  assert.equal(firefox.api.runtime.onMessage.size(), 1);
  await activity.stop(tabId);
  assert.equal(firefox.api.runtime.onMessage.size(), 1);
  assert.equal(firefox.api.webRequest.onBeforeRequest.size(), 1);
  await activity.stop(8);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  assert.equal(firefox.api.webNavigation.onCommitted.size(), 0);
});

test('a start that fails after the tab was released leaves the release in place', async () => {
  let fail;
  const firefox = fakeFirefox(({ args }) =>
    args[1] === false
      ? Promise.resolve([])
      : new Promise((_resolve, reject) => {
          fail = reject;
        }),
  );
  const activity = createPageActivity(firefox.api);
  const starting = activity.start({ ...scope, getFrames: firefox.api.webNavigation.getAllFrames });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(activity.tracking(tabId), true);
  await activity.stop(tabId);
  assert.equal(firefox.api.runtime.onMessage.size(), 0);
  fail(new Error('The tab closed.'));
  await assert.rejects(starting, /tab closed/);
  assert.equal(activity.tracking(tabId), false);
});

test('concurrent starts for one Firefox tab register a single set of request listeners', async () => {
  const { api, injections } = fakeFirefox();
  const { devtools } = createFirefoxPorts(api);
  const [first, second] = await Promise.all([devtools.startLog(scope), devtools.startLog(scope)]);
  assert.deepEqual(second, first);
  assert.equal(injections.length, 2, 'only one relay and one console hook were injected');
  assert.equal(api.webRequest.onCompleted.size(), 1);
  await devtools.stopLog(tabId);
  assert.equal(api.webRequest.onCompleted.size(), 0);
});

test('Firefox diagnostics samples only the shared page and returns redacted aggregate and detail receipts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
  const { api, sender, message } = fakeFirefox();
  const { diagnostics, devtools } = createFirefoxPorts(api);
  const documentSignal = new AbortController().signal;
  await devtools.startLog(scope);
  const call = diagnostics({ ...scope, documentSignal, detail: true, durationMs: 250 });
  await new Promise((resolve) => setImmediate(resolve));
  for (let count = 0; count < 27; count++) {
    api.runtime.onMessage.emit(message({ level: 'warning', timestamp: 110, text: 'private console text' }), sender());
  }
  api.runtime.onMessage.emit(message({ level: 'error', timestamp: 90, exception: true }), sender());
  api.runtime.onMessage.emit(message({ level: 'error' }), sender({ url: 'https://unshared.test/' }));
  const request = (requestId, url = origin + '/private-path') => ({
    requestId,
    url,
    method: 'GET',
    type: 'xmlhttprequest',
    documentUrl: origin + '/page',
    timeStamp: 100,
  });
  const requests = ['done', 'error', 'canceled', 'pending', 'success'].map((id) => request(id));
  for (const details of [...requests, request('other', 'https://unshared.test/')]) {
    api.webRequest.onBeforeRequest.emit(details);
  }
  api.webRequest.onCompleted.emit({ ...requests[0], statusCode: 404, timeStamp: 120 });
  api.webRequest.onErrorOccurred.emit({ ...requests[1], error: 'NS_ERROR_FAILURE', timeStamp: 122 });
  api.webRequest.onErrorOccurred.emit({ ...requests[2], error: 'NS_BINDING_ABORTED', timeStamp: 124 });
  api.webRequest.onCompleted.emit({ ...requests[4], statusCode: 200, timeStamp: 126 });
  t.mock.timers.tick(250);
  const { detail, ...summary } = await call;
  assert.deepEqual(summary, {
    sampledMilliseconds: 250,
    console: { levels: { warning: 27 }, uncaughtExceptions: 1 },
    network: {
      requests: 5,
      pending: 1,
      httpErrors: 1,
      methods: { GET: 5 },
      resourceTypes: { XHR: 5 },
      responseClasses: { '4xx': 1, '2xx': 1 },
      failures: { network: 1, canceled: 1 },
    },
    truncated: false,
  });
  assert.equal(detail.console.length, 24);
  assert.equal(detail.truncated, true);
  assert.deepEqual(
    detail.network.map(({ outcome }) => outcome),
    ['finished', 'failed', 'failed', 'pending', 'finished'],
  );
  assert.doesNotMatch(JSON.stringify(detail), /private/);
  assert.equal(api.runtime.onMessage.size(), 1, 'the concurrent developer log remains active');
  await devtools.stopLog(tabId);
  assert.equal(api.runtime.onMessage.size(), 0);
});

test('Firefox diagnostics can sample past the longest timer delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1 });
  const { api } = fakeFirefox();
  const { diagnostics } = createFirefoxPorts(api);
  const timerRange = 2 ** 31 - 1;
  const durationMs = timerRange + 500;
  const documentSignal = new AbortController().signal;
  const call = diagnostics({ ...scope, documentSignal, durationMs });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(timerRange);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(api.webRequest.onCompleted.size(), 1, 'the sample remains active between timer chunks');
  t.mock.timers.tick(500);
  assert.equal((await call).sampledMilliseconds, durationMs);
});

test('Firefox diagnostics releases the sample on cancellation and on scope changes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1 });
  const { api, state } = fakeFirefox();
  const { diagnostics } = createFirefoxPorts(api);
  const document = new AbortController();
  const signal = new AbortController();
  const sample = (options) => diagnostics({ ...scope, documentSignal: document.signal, ...options });
  const canceled = assert.rejects(sample({ signal: signal.signal }), /canceled/);
  await new Promise((resolve) => setImmediate(resolve));
  signal.abort(new Error('canceled'));
  await canceled;
  assert.equal(api.webRequest.onCompleted.size(), 0);
  const changed = assert.rejects(sample({ durationMs: 250 }), /page changed|shared.*changed/i);
  await new Promise((resolve) => setImmediate(resolve));
  state.frames = [];
  t.mock.timers.tick(250);
  await changed;
  assert.equal(api.webRequest.onCompleted.size(), 0);

  state.frames = [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: origin + '/' }];
  const summary = sample({});
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1500);
  assert.equal((await summary).detail, undefined);
  document.abort(new Error('document closed'));
  await assert.rejects(sample({}), /document closed/);
});

test('a detail read enables request details for subsequent Firefox events', async () => {
  const { api } = fakeFirefox();
  const activity = createPageActivity(api);
  const getFrames = api.webNavigation.getAllFrames;
  await activity.start({ tabId, documentId: 'doc', origin, getFrames });
  assert.equal(activity.read(tabId, { kind: 'network', origin, detail: true }).total, 0);
  api.webRequest.onBeforeRequest.emit({
    requestId: 'detail',
    url: origin + '/detail',
    documentUrl: origin + '/',
    type: 'xmlhttprequest',
  });
  assert.equal(
    activity.read(tabId, { kind: 'network', origin, detail: true }).entries[0].details.responseBody.unavailable,
    'response stream is unavailable',
  );
  await activity.stop(tabId);
});

test('a request registration failure rolls back the partial watch and permits retry', async (t) => {
  const { api } = fakeFirefox();
  const activity = createPageActivity(api);
  const target = { ...scope, getFrames: api.webNavigation.getAllFrames };
  const failure = new Error('Firefox refused header registration.');
  const registration = t.mock.method(api.webRequest.onHeadersReceived, 'addListener');
  registration.mock.mockImplementationOnce(() => {
    throw failure;
  });
  await assert.rejects(activity.start(target), (error) => error === failure);
  assert.equal(activity.tracking(tabId), false);
  assert.equal(api.runtime.onMessage.size(), 0);
  assert.equal(api.webNavigation.onCommitted.size(), 0);
  assert.deepEqual(
    Object.values(api.webRequest).map((event) => event.size()),
    [0, 0, 0, 0, 0, 0],
  );
  assert.equal((await activity.start(target)).tracking, true);
  assert.deepEqual(
    Object.values(api.webRequest).map((event) => event.size()),
    [1, 1, 1, 1, 1, 1],
  );
  await activity.stop(tabId);
});

test('the last observer disables the page hook even if the relay was still opening', async () => {
  const gate = Promise.withResolvers();
  const { api, injections } = fakeFirefox(({ func }) => (func === relayPageConsole ? gate.promise : []));
  const one = createPageActivity(api);
  const two = createPageActivity(api);
  const target = { ...scope, getFrames: api.webNavigation.getAllFrames };
  const starts = [one.start(target), two.start(target)];
  await new Promise((resolve) => setImmediate(resolve));
  await one.stop(tabId);
  assert.equal(injections.length, 2);
  await two.stop(tabId);
  assert.deepEqual(injections.at(-1).args, ['ainsep-console-entry', false]);
  gate.resolve([]);
  await Promise.all(starts);
  assert.equal(injections.length, 3);
});

test('a failed request watch cannot release another observer’s console hook', async (t) => {
  const { api, injections } = fakeFirefox();
  const target = { ...scope, getFrames: api.webNavigation.getAllFrames };
  const live = createPageActivity(api);
  await live.start(target);
  const other = createPageActivity(api);
  t.mock.method(api.webRequest.onHeadersReceived, 'addListener', () => {
    throw new Error('Watch failed');
  });
  await assert.rejects(other.start(target), /Watch failed/);
  assert.equal(injections.length, 2);
  await live.stop(tabId);
  assert.deepEqual(injections.at(-1).args, ['ainsep-console-entry', false]);
});

test('cancelling before or during scope verification leaves Firefox tracking idle', async () => {
  const firefox = fakeFirefox();
  const abort = new AbortController();
  const getFrames = firefox.api.webNavigation.getAllFrames;
  firefox.api.webNavigation.getAllFrames = async () => {
    abort.abort(new Error('Cancelled while verifying'));
    return getFrames();
  };
  const { devtools } = createFirefoxPorts(firefox.api);
  await assert.rejects(devtools.startLog({ ...scope, signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(devtools.startLog({ ...scope, signal: abort.signal }), /Cancelled while verifying/);
  assert.equal(devtools.tracking(tabId), false);
  assert.deepEqual(firefox.injections, []);
});

test('stopping a routed Firefox log waits for the pending hook before disabling it', async () => {
  const entered = Promise.withResolvers();
  const injected = Promise.withResolvers();
  const firefox = fakeFirefox(({ world, target, args }) => {
    if (world === 'MAIN' && target.frameIds && args[1]) {
      entered.resolve();
      return injected.promise;
    }
    return [];
  });
  const { devtools } = createFirefoxPorts(firefox.api);
  await devtools.startLog(scope);
  devtools.navigationCommitted({ tabId, frameId: 0 });
  await entered.promise;
  const stopped = devtools.stopLog(tabId);
  assert.equal(devtools.tracking(tabId), false);
  assert.equal(firefox.injections.at(-1).args[1], true, 'leave the hook alone while its earlier install is pending');
  injected.resolve([]);
  await stopped;
  assert.deepEqual(firefox.injections.at(-1).args, ['ainsep-console-entry', false]);
  devtools.navigationCommitted({ tabId, frameId: 0 });
  assert.deepEqual(
    firefox.injections.at(-1).args,
    ['ainsep-console-entry', false],
    'released logs ignore later commits',
  );
});

test('Firefox observes the richest request records and scopes route controls and console cursors to its tracker', async () => {
  const firefox = fakeFirefox();
  const { devtools } = createFirefoxPorts(firefox.api);
  let serial = 0;
  await devtools.startLog({ ...scope, href: origin + '/', newId: () => 'public-' + ++serial });
  const controller = new AbortController();
  assert.equal(devtools.networkRoutes(tabId), undefined);
  const stop = await devtools.openNetworkRoutes({ tabId, signal: controller.signal, newId: () => 'route' });
  const entry = devtools.networkRoutes(tabId).add({ url: origin + '/blocked', action: 'block' });
  assert.equal(entry.routeId, 'route');
  firefox.api.webRequest.onBeforeRequest.emit({
    requestId: 'blocking-request',
    type: 'xmlhttprequest',
    url: origin + '/blocked',
    documentUrl: origin + '/',
    method: 'GET',
    timeStamp: 1200,
  });
  assert.equal((await devtools.networkRecords(tabId, {}))[0].route.action, 'block');
  const events = [];
  const feed = devtools.consoleFeed(tabId);
  feed.subscribe({ emit: (event) => events.push(event) });
  firefox.api.runtime.onMessage.emit(firefox.message({ text: 'first', level: 'log' }), firefox.sender());
  firefox.api.runtime.onMessage.emit(firefox.message({ text: 'second', level: 'log' }), firefox.sender());
  const console = read(devtools, 'console', { cursor: true, after: 0, limit: 1 });
  assert.equal(console.nextSequence, 1);
  assert.equal(console.highWaterMark, 2);
  assert.equal(events[1].entry.text, 'second');
  const stopReplacement = await devtools.openNetworkRoutes({ tabId, signal: controller.signal, newId: () => 'next' });
  const replacement = devtools.networkRoutes(tabId);
  stop();
  assert.equal(devtools.networkRoutes(tabId), replacement);
  stopReplacement();
  assert.equal(devtools.networkRoutes(tabId), undefined);
  await assert.rejects(
    devtools.openNetworkRoutes({
      tabId,
      signal: AbortSignal.abort(new Error('cancelled')),
      newId: () => 'other',
    }),
    /cancelled/,
  );
  await devtools.stopLog(tabId);
});
