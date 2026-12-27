import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createActivity } from '../../../../src/core/activity-log.js';
import { createConsoleFeed } from '../../../../src/core/console-feed.js';
import { createRouteRules } from '../../../../src/core/network-routes.js';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';
import {
  reportRouteInterruption,
  withDeveloperInterruption,
} from '../../../../src/core/controller/developer-interruptions.js';

const id = '12345678-1234-4234-9234-123456789012';
const noBody = { unavailable: 'not captured' };
const request = {
  requestId: id,
  url: origin + '/api',
  method: 'GET',
  type: 'Fetch',
  complete: true,
  status: 200,
  redirectUrl: '',
  timing: {
    startedAt: '2026-12-24T12:00:00.000Z',
    dnsMs: null,
    connectMs: null,
    sendMs: 1,
    waitMs: 2,
    receiveMs: 1,
    sslMs: null,
    totalMs: 4,
  },
  requestHeaders: null,
  responseHeaders: [],
  requestBody: noBody,
  responseBody: { format: 'json', body: { result: 'ok' } },
  omissions: { requestBody: 'not captured' },
  redacted: true,
};

function developerPorts() {
  let tracking = false;
  let rules;
  let feed;
  const saved = [];
  const observed = [];
  return {
    saved,
    observed,
    files: {
      async saveGenerated(scope, { chunks, bytes }, { filename, mimeType }) {
        saved.push({ filename, mimeType, text: new TextDecoder().decode(chunks[0]) });
        const downloadId = 4;
        const fileId = scope.artifact.started({ filename, mimeType, downloadId });
        scope.artifact.completed(fileId, { chunks, bytes, mimeType, filename });
        return { fileId, filename, mimeType, bytes, downloadId, complete: true };
      },
    },
    devtools: {
      async startLog({ newId }) {
        tracking = true;
        feed = createConsoleFeed(createActivity(0).console, newId);
      },
      tracking: () => tracking,
      stopLog: async () => {
        tracking = false;
      },
      readLog: (_tab, query) => {
        observed.push(query);
        return { entries: [], ...feed.cursor() };
      },
      consoleFeed: () => feed,
      networkRecords: async (_tab, { requestId, urlPattern }) => {
        if (requestId && requestId !== id) return [];
        if (urlPattern === 'empty') return [];
        if (urlPattern === 'mixed')
          return [
            request,
            { ...request, complete: false, omissions: { responseBody: 'pending' } },
            { ...request, omissions: {} },
          ];
        return [request];
      },
      networkRoutes: () => rules,
      openNetworkRoutes: async ({ newId }) => {
        rules = createRouteRules(newId);
        return () => {
          rules.clear();
          rules = undefined;
        };
      },
    },
  };
}

test('network get and HAR use the retained grant and the generated-file receipt', async (t) => {
  const ports = developerPorts();
  const { call, controller } = await controllerFixture(t, ports);
  const get = await call('browser_network', { action: 'get', requestId: id });
  assert.deepEqual(get.request, request);
  assert.equal((await call('browser_network')).untrustedPageContent, true);
  await call('browser_network', { action: 'list', detail: true });
  assert.equal(ports.observed.at(-1).capture, true);
  const har = await call('browser_network', { action: 'har', saveAs: 'test/path.har' });
  assert.equal(har.entries, 1);
  assert.equal(har.file.filename, 'test-path.har');
  const file = await controller.call(owner, 'browser_artifact', { args: { action: 'read', fileId: har.file.fileId } });
  assert.equal(JSON.parse(file.text).log.entries[0]._requestId, id);
  const stored = await call('browser_network', { action: 'get', requestId: id, output: 'artifact', saveAs: '...' });
  assert.equal(stored.file.filename, 'request.json');
  const downloaded = await call('browser_network', { action: 'har', output: 'file', saveAs: 'other.har' });
  assert.equal(downloaded.file.downloadId, 4);
  assert.equal(ports.saved[0].mimeType, 'application/json');
  assert.equal((await call('browser_network', { action: 'har', urlPattern: 'empty' })).entries, 0);
  const mixed = await call('browser_network', { action: 'har', urlPattern: 'mixed' });
  assert.deepEqual(mixed.omissions, { unavailableBodies: 2, pendingRequests: 1 });
  await assert.rejects(
    call('browser_network', { action: 'get', requestId: '0'.repeat(36) }),
    ({ failure }) => failure.code === 'REQUEST_NOT_FOUND',
  );
  controller.release(tabId);
  await assert.rejects(call('browser_network', { action: 'get', requestId: id }), /share/i);
});

test('grant-local request rules read fixture files and release their dispatcher when removed', async (t) => {
  const ports = developerPorts();
  const { call } = await controllerFixture(t, ports);
  const network = (args) => call('browser_network', args);
  assert.deepEqual((await network({ action: 'routes' })).routes, []);
  assert.equal((await network({ action: 'unroute', routeId: id })).removed, false);
  assert.equal((await network({ action: 'clearRoutes' })).removed, 0);
  const url = origin + '/api';
  const block = await network({ action: 'route', route: { url, action: 'block' } });
  const handler = ports.devtools.networkRoutes(tabId);
  assert.ok(handler);
  await assert.rejects(
    network({ action: 'route', route: { url, action: 'fulfill', response: { fileId: id } } }),
    /not available/,
  );
  await assert.rejects(
    network({ action: 'route', route: { url, action: 'fulfill', response: { status: 204, body: 'body' } } }),
    /cannot carry/,
  );
  const replacement = await network({
    action: 'route',
    route: { url, action: 'replaceBody', response: { base64Body: 'eA==' } },
  });
  assert.ok(replacement.installed);
  assert.equal((await network({ action: 'unroute', routeId: block.routeId })).removed, true);
  assert.deepEqual([...handler.match({ url }).response.bytes], [120]);
  const { file } = await network({ action: 'get', requestId: id, output: 'artifact' });
  const mock = await network({
    action: 'route',
    route: { url: origin + '/mock', action: 'fulfill', response: { fileId: file.fileId } },
  });
  assert.ok(mock.installed);
  assert.equal((await network({ action: 'routes' })).routes.length, 2);
  assert.equal((await network({ action: 'unroute', routeId: replacement.routeId })).removed, true);
  assert.equal((await network({ action: 'unroute', routeId: mock.routeId })).removed, true);
  assert.equal(ports.devtools.networkRoutes(tabId), undefined);
  await network({ action: 'route', route: { url, action: 'block' } });
  await network({ action: 'route', route: { url, action: 'fulfill', response: {} } });
  await network({ action: 'clearRoutes' });
  assert.equal(ports.devtools.networkRoutes(tabId), undefined);
});

test('request rules disappear when their browser dispatcher detaches and start cleanly again', async (t) => {
  const ports = developerPorts();
  const current = ports.devtools.networkRoutes;
  const open = ports.devtools.openNetworkRoutes;
  let detached = false;
  ports.devtools.networkRoutes = () => (detached ? undefined : current());
  ports.devtools.openNetworkRoutes = (options) => {
    detached = false;
    return open(options);
  };
  const { call } = await controllerFixture(t, ports);
  const route = { url: origin + '/api', action: 'block' };
  await call('browser_network', { action: 'route', route });
  detached = true;
  assert.deepEqual((await call('browser_network', { action: 'routes' })).routes, []);
  await call('browser_network', { action: 'route', route });
  assert.equal((await call('browser_network', { action: 'routes' })).routes.length, 1);
});

test('console subscriptions are scoped to the grant and can be removed by their exact ID', async (t) => {
  const ports = developerPorts();
  const { call, controller } = await controllerFixture(t, ports);
  const events = [];
  const receipt = await controller.call(owner, 'browser_console', {
    args: { tabId, action: 'subscribe', pattern: 'sample', after: 0 },
    emitDeveloper: (event) => events.push(event),
  });
  const feed = ports.devtools.consoleFeed(tabId);
  feed.append({ level: 'error', text: 'sample' });
  assert.equal(events[0].tabId, tabId);
  assert.equal(events[0].subscriptionId, receipt.subscriptionId);
  await call('browser_console', { after: receipt.nextSequence });
  assert.equal(ports.observed.at(-1).cursor, true);
  assert.equal((await call('browser_console', { action: 'unsubscribe', subscriptionId: id })).removed, false);
  assert.equal(
    (await call('browser_console', { action: 'unsubscribe', subscriptionId: receipt.subscriptionId })).removed,
    true,
  );
  feed.append({ level: 'error', text: 'sample after removal' });
  assert.equal(events.length, 1);
});

test('worker console reads and subscriptions report association coverage and filter the same feed', async (t) => {
  const ports = developerPorts();
  const requests = [];
  ports.devtools.startWorkerLog = async (target) => {
    requests.push(target);
    return { coverage: 'associated-workers' };
  };
  const { call } = await controllerFixture(t, ports);
  const read = await call('browser_console', { action: 'read', source: 'service_worker' });
  assert.equal(read.coverage, 'associated-workers');
  assert.equal(ports.observed.at(-1).source, 'service_worker');
  const live = await call('browser_console', { action: 'subscribe', source: 'all' });
  assert.equal(live.coverage, 'associated-workers');
  ports.devtools.consoleFeed(tabId).append({ text: 'worker', level: 'info', source: 'service_worker' });
  await call('browser_console', { action: 'unsubscribe', subscriptionId: live.subscriptionId });
  assert.deepEqual(requests, [tabId, tabId]);
});

test('a callback queued before release cannot deliver a console notification to the old grant', async (t) => {
  const ports = developerPorts();
  const current = ports.devtools.consoleFeed;
  let queued;
  ports.devtools.consoleFeed = (target) => {
    const feed = current(target);
    return {
      ...feed,
      subscribe(options) {
        queued = options.emit;
        return feed.subscribe(options);
      },
    };
  };
  const { controller } = await controllerFixture(t, ports);
  const events = [];
  await controller.call(owner, 'browser_console', {
    args: { tabId, action: 'subscribe' },
    emitDeveloper: (message) => events.push(message),
  });
  controller.release(tabId);
  queued({ entry: { source: 'page', text: 'late' }, sequence: 1 });
  assert.deepEqual(events, []);
});

test('page metrics preserve their old reply and add explicit Vitals availability only when requested', async (t) => {
  const browser = {
    async runInPage(_tab, documentId, operation) {
      assert.equal(documentId, 'root');
      assert.equal(operation.kind, 'page-metrics');
      return { readyState: 'complete' };
    },
  };
  const performance = {
    metrics: async () => ({ entries: [], supported: ['layout-shift'], initialCoverage: 'partial' }),
  };
  const { call } = await controllerFixture(t, { browser, performance });
  const legacy = await call('browser_page_metrics', { vitals: false });
  assert.deepEqual(legacy, { tabId, readyState: 'complete' });
  const extra = await call('browser_page_metrics', { vitals: true });
  assert.equal(extra.vitals.cls, 0);
  assert.equal(extra.vitals.lcpMs, null);
  assert.match(extra.vitals.reasons.inpMs, /does not expose/);
  assert.equal(extra.untrustedPageContent, true);
});

test('the active grant can set, report and reset emulation sections', async (t) => {
  let emulated;
  let opened = 0;
  const ports = {
    emulation: {
      current: () => emulated,
      async open() {
        opened++;
        emulated = {
          status: () => ({ active: true, applied: ['viewport'] }),
          set: async (settings) => ({ active: Boolean(settings.viewport), applied: Object.keys(settings) }),
        };
        return {
          value: emulated,
          dispose: () => {
            emulated = undefined;
          },
        };
      },
    },
  };
  const { call } = await controllerFixture(t, ports);
  const emulate = (action, fields) => call('browser_emulate', { ...fields, action });
  assert.equal((await emulate('status')).active, false);
  assert.equal((await emulate('set', { viewport: { width: 500, height: 500 } })).active, true);
  assert.deepEqual((await emulate('status')).applied, ['viewport']);
  await call('browser_emulate', { action: 'set', touch: { enabled: true } }, new AbortController().signal);
  assert.equal((await emulate('reset', { reset: ['viewport'] })).active, false);
  assert.equal((await emulate('reset')).active, false);
  await emulate('set', { viewport: { width: 500, height: 500 } });
  assert.equal((await emulate('reset')).active, false);
  await emulate('set', { viewport: { width: 500, height: 500 } });
  emulated = undefined;
  assert.equal((await emulate('status')).active, false);
  await emulate('set', { viewport: { width: 500, height: 500 } });
  assert.equal(opened, 4);
});

test('the storage controller checks the exact frame and preserves cookie IDs and privacy', async (t) => {
  const ports = {
    siteStorage: async (scope, input) => ({
      documentId: scope.documentId,
      entries:
        input.area === 'cookies'
          ? [{ cookieId: input.allocateCookieId('cookie'), value: 'theme' }]
          : [
              { key: 'password', value: 'fixture-secret' },
              { key: 'data', value: { token: 'another-secret' } },
            ],
    }),
  };
  const { call } = await controllerFixture(t, ports);
  const storage = await call('browser_storage', { area: 'local', action: 'list', frameId: 3 });
  assert.equal(storage.documentId, 'child');
  assert.equal(storage.entries[0].hidden, true);
  assert.equal(storage.entries[1].value.token, '[redacted]');
  const cookieArgs = { area: 'cookies', action: 'list' };
  assert.deepEqual(
    (await call('browser_storage', cookieArgs)).entries,
    (await call('browser_storage', cookieArgs)).entries,
  );
  await assert.rejects(call('browser_storage', { ...cookieArgs, cursor: '00' }), /Invalid storage cursor/);
});

test('a long stored value is read in pages and a short one stays whole', async (t) => {
  // Larger than one reply may carry whole.
  const long = 'a '.repeat(256 * 1024);
  const values = { long, short: 'kept', record: { note: long } };
  const siteStorage = async (scope, { key }) => ({ found: true, key, value: values[key] });
  const { call } = await controllerFixture(t, { siteStorage });
  const get = (key, fields) => call('browser_storage', { area: 'local', action: 'get', key, ...fields });
  const first = await get('long');
  assert.equal(first.value, long.slice(0, first.nextOffset));
  const next = await get('long', { offset: first.nextOffset, maxChars: 10 });
  assert.equal(next.value, long.slice(first.nextOffset, first.nextOffset + 10));
  assert.equal((await get('short')).value, 'kept');
  assert.equal((await get('short', { offset: 1 })).value, 'ept');
  const record = await get('record');
  assert.equal(record.valueEncoding, 'json');
  assert.equal(record.value, JSON.stringify(values.record).slice(0, record.nextOffset));
});

test('the active grant can start, save and discard Chrome traces', async (t) => {
  let closed = 0;
  const ports = {
    ...developerPorts(),
    performance: {
      async open() {
        return async () => {
          closed++;
          return [];
        };
      },
    },
    engineTrace: async () => ({ stop: async ({ collect }) => collect && { traceEvents: [] } }),
  };
  const { call } = await controllerFixture(t, ports);
  const diagnostics = (action, fields) => call('browser_diagnostics', { ...fields, action });
  await assert.rejects(diagnostics('traceStatus', { traceId: id }), /no longer active/);
  const { traceId, format } = await diagnostics('startTrace');
  assert.equal(format, 'chrome-trace');
  assert.equal((await diagnostics('traceStatus', { traceId })).active, true);
  const args = { action: 'stopTrace', traceId, output: 'file', saveAs: 'trace.json' };
  assert.equal((await call('browser_diagnostics', args, new AbortController().signal)).file.complete, true);
  const next = await diagnostics('startTrace');
  assert.equal((await diagnostics('discardTrace', { traceId: next.traceId })).discarded, true);
  assert.equal(closed, 2);
});

function authenticatorPort() {
  let devices;
  return {
    current: () => devices,
    async open() {
      const entries = new Set();
      devices = {
        create: async () => {
          entries.add(id);
          return { authenticatorId: id };
        },
        configure: async () => ({ automaticPresence: false }),
        list: async () => [...entries],
        remove: async (key) => entries.delete(key),
        clear: async () => {
          const count = entries.size;
          entries.clear();
          return count;
        },
        empty: () => !entries.size,
      };
      return {
        value: devices,
        dispose: () => {
          devices = undefined;
        },
      };
    },
  };
}

test('the active grant manages virtual devices and releases the adapter after removing the last', async (t) => {
  const authenticators = authenticatorPort();
  const { call } = await controllerFixture(t, { authenticators });
  const auth = (action, fields) => call('browser_webauthn', { ...fields, action });
  assert.deepEqual((await auth('list')).authenticators, []);
  assert.equal((await auth('clear')).removed, 0);
  assert.equal((await auth('remove', { authenticatorId: id })).removed, false);
  await assert.rejects(auth('configure', { authenticatorId: id, options: { verified: false } }), /no longer available/);
  assert.equal((await auth('create')).authenticatorId, id);
  assert.deepEqual((await auth('list')).authenticators, [id]);
  assert.equal(
    (await auth('configure', { authenticatorId: id, options: { automaticPresence: false } })).automaticPresence,
    false,
  );
  assert.equal((await auth('clear')).removed, 1);
  assert.equal(authenticators.current(), undefined);
  await auth('create');
  assert.equal((await auth('remove', { authenticatorId: id })).removed, true);
  assert.equal(authenticators.current(), undefined);
});

test('a lost debugger attachment leaves no stale virtual authenticator and can be reopened', async (t) => {
  const authenticators = authenticatorPort();
  const current = authenticators.current;
  const open = authenticators.open;
  let lost = false;
  authenticators.current = () => (lost ? undefined : current());
  authenticators.open = () => {
    lost = false;
    return open();
  };
  const { call } = await controllerFixture(t, { authenticators });
  await call('browser_webauthn', { action: 'create' });
  lost = true;
  assert.deepEqual((await call('browser_webauthn', { action: 'list' })).authenticators, []);
  await call('browser_webauthn', { action: 'create' });
  assert.deepEqual((await call('browser_webauthn', { action: 'list' })).authenticators, [id]);
});

test('virtual authenticator handles are invisible to a replacement grant until the previous devices retire', async (t) => {
  const retiring = Promise.withResolvers();
  const authenticators = authenticatorPort();
  const open = authenticators.open;
  authenticators.open = async () => {
    const handle = await open();
    return {
      value: handle.value,
      dispose: async () => {
        await retiring.promise;
        handle.dispose();
      },
    };
  };
  const { call, controller } = await controllerFixture(t, { authenticators });
  await call('browser_webauthn', { action: 'create' });
  const next = 'replacement';
  controller.connect(next, 'Replacement sidebar');
  await controller.share({ owner: next, panel: next, tabId, origin, transfer: true });
  const inspect = controller.call(next, 'browser_webauthn', { args: { tabId, action: 'list' } });
  let resolved = false;
  void inspect.then(() => {
    resolved = true;
  });
  await setImmediate();
  retiring.resolve();
  assert.equal(resolved, false);
  assert.deepEqual((await inspect).authenticators, []);
});

test('logpoint tools reuse the current tracker and close their grant feature after the last point', async (t) => {
  const ports = developerPorts();
  let points;
  let report;
  let closed = 0;
  let refuse = true;
  const map = new Map();
  ports.devtools.logpoints = () => points;
  ports.devtools.openLogpoints = async (target) => {
    report = target.report;
    points = {
      set: async (point) => {
        if (refuse) throw new Error('Expression did not compile');
        map.set(id, point);
        return { logpointId: id, state: 'pending', locations: [] };
      },
      list: () => [...map.values()],
      remove: async (key) => map.delete(key),
      clear: async () => {
        const size = map.size;
        map.clear();
        return size;
      },
    };
    return {
      value: points,
      dispose: async () => {
        closed++;
        points = undefined;
      },
    };
  };
  const { call } = await controllerFixture(t, ports);
  const log = (action, fields) => call('browser_console', { action, ...fields });
  assert.deepEqual((await log('logpoints')).logpoints, []);
  assert.equal((await log('removeLogpoint', { logpointId: id })).removed, false);
  assert.equal((await log('clearLogpoints')).removed, 0);
  const logpoint = { url: origin + '/fixture.js', line: 1, message: 'Fixture' };
  await assert.rejects(log('setLogpoint', { logpoint }), /did not compile/);
  assert.equal(closed, 1);
  refuse = false;
  assert.equal((await log('setLogpoint', { logpoint })).logpointId, id);
  assert.equal((await log('setLogpoint', { logpoint })).logpointId, id);
  report(['log']);
  assert.match((await log('logpoints')).developerInterruption, /paused request or script/);
  refuse = true;
  await assert.rejects(log('setLogpoint', { logpoint }), /did not compile/);
  assert.equal(closed, 1, 'leave other logpoints active');
  refuse = false;
  assert.deepEqual((await log('logpoints')).logpoints, [logpoint]);
  assert.equal((await log('removeLogpoint', { logpointId: id })).removed, true);
  assert.equal(closed, 2);
  await log('setLogpoint', { logpoint });
  assert.equal((await log('clearLogpoints')).removed, 1);
  assert.equal(closed, 3);
  await log('setLogpoint', { logpoint });
  points = undefined;
  assert.deepEqual((await log('logpoints')).logpoints, []);
});

function replaceableDeveloperFeatures({ entered, retiring }) {
  const ports = developerPorts();
  const openRoutes = ports.devtools.openNetworkRoutes;
  function delayed(stop) {
    return async () => {
      entered.resolve();
      await retiring.promise;
      await stop();
    };
  }
  ports.devtools.openNetworkRoutes = async (target) => delayed(await openRoutes(target));
  let points;
  ports.devtools.logpoints = () => points;
  ports.devtools.openLogpoints = async () => {
    points = { set: async () => ({ logpointId: id }), list: () => [{ logpointId: id }] };
    return {
      value: points,
      dispose: delayed(() => {
        points = undefined;
      }),
    };
  };
  return ports;
}

for (const { tool, set, list, field } of [
  {
    tool: 'browser_network',
    set: { action: 'route', route: { url: origin, action: 'block' } },
    list: 'routes',
    field: 'routes',
  },
  {
    tool: 'browser_console',
    set: { action: 'setLogpoint', logpoint: { url: origin, line: 1, message: 'fixture' } },
    list: 'logpoints',
    field: 'logpoints',
  },
]) {
  test(`${list} wait for the previous share to retire and hide its entries from the new agent`, async (t) => {
    const entered = Promise.withResolvers();
    const retiring = Promise.withResolvers();
    const ports = replaceableDeveloperFeatures({ entered, retiring });
    const { call, controller } = await controllerFixture(t, ports);
    await call(tool, set);
    const next = 'replacement-owner';
    controller.connect(next, 'Replacement sidebar');
    await controller.share({ owner: next, panel: next, tabId, origin, transfer: true });
    await entered.promise;
    let answered = false;
    const pending = controller.call(next, tool, { args: { tabId, action: list } }).then((reply) => {
      answered = true;
      return reply;
    });
    await setImmediate();
    retiring.resolve();
    assert.equal(answered, false);
    assert.deepEqual((await pending)[field], []);
  });
}

test('a debugger recovery reports the lost developer features to the owning agent and retires its trace', async (t) => {
  const ports = developerPorts();
  const open = ports.devtools.openNetworkRoutes;
  let report;
  let failSave = false;
  ports.devtools.openNetworkRoutes = async (target) => {
    report = target.report;
    return open(target);
  };
  ports.emulation = {
    current: () => {
      if (failSave) throw new Error('Chrome no longer has this handle');
    },
  };
  ports.authenticators = { current: () => undefined };
  ports.performance = { open: async () => async () => [] };
  const { call, controller } = await controllerFixture(t, ports);
  await call('browser_network', { action: 'route', route: { url: origin, action: 'block' } });
  const { traceId } = await call('browser_diagnostics', { action: 'startTrace' });
  report(['routes']);
  assert.match(
    (await call('browser_network', { action: 'routes' })).developerInterruption,
    /stopped request interception/,
  );
  report(['log', 'routes', 'emulation', 'webauthn', 'trace', 'pointerHold']);
  await assert.rejects(
    call('browser_diagnostics', { action: 'traceStatus', traceId }),
    /reset its shared debugger.*no longer active/,
  );
  failSave = true;
  await assert.rejects(
    call('browser_emulate', { action: 'status' }),
    /reset its shared debugger.*no longer has this handle/,
  );
  assert.match((await call('browser_console', {})).developerInterruption, /paused request or script/);
  assert.equal((await call('browser_console', {})).developerInterruption, undefined);
  assert.match((await call('browser_webauthn', { action: 'list' })).developerInterruption, /reset its shared debugger/);
  const scope = { features: {}, signal: new AbortController().signal };
  const state = { developer: { features: scope.features } };
  reportRouteInterruption(scope, ['recording', 'pointerHold', 'unknown']);
  for (const tool of ['browser_record', 'browser_mouse']) {
    const reply = await withDeveloperInterruption(state, tool, async () => ({}));
    assert.match(reply.developerInterruption, /paused request or script/);
  }
  controller.release(tabId);
  assert.doesNotThrow(() => report(['routes']));
});

test('a controller without the matching grant-scoped ports returns stable capability errors', async (t) => {
  const { call, controller } = await controllerFixture(t);
  for (const [name, fields] of [
    ['browser_network', { action: 'routes' }],
    ['browser_console', { action: 'logpoints' }],
    ['browser_emulate', { action: 'status' }],
    ['browser_storage', { area: 'local', action: 'list' }],
    ['browser_diagnostics', { action: 'startTrace' }],
    ['browser_webauthn', { action: 'list' }],
  ]) {
    await assert.rejects(call(name, fields), ({ failure }) => failure.code === 'UNSUPPORTED_CAPABILITY');
  }
  await assert.rejects(
    controller.call(owner, 'browser_history', { args: { action: 'search_history', query: '' } }),
    ({ failure }) => failure.code === 'UNSUPPORTED_CAPABILITY',
  );
});

test('history and bookmark searches dispatch without using a tab grant', async (t) => {
  const passed = [];
  const library = {
    search: (input) => {
      passed.push(input);
      return { entries: [] };
    },
  };
  const { controller } = await controllerFixture(t, { library });
  controller.release(tabId);
  for (const action of ['search_history', 'search_bookmarks']) {
    const args = { action, query: '' };
    assert.deepEqual(await controller.call(owner, 'browser_history', { args }), { entries: [] });
  }
  assert.deepEqual(
    passed.map(({ action }) => action),
    ['search_history', 'search_bookmarks'],
  );
});

test('Firefox trace artifact exposes an explicitly Web Performance timeline after the grant stops collection', async (t) => {
  const { call, controller } = await controllerFixture(t, {
    performance: {
      async open() {
        return async () => [
          {
            timeOrigin: 100,
            supported: [],
            entries: [{ entryType: 'navigation', startTime: 0, duration: 10 }],
            final: true,
            initialCoverage: 'buffered',
          },
        ];
      },
    },
  });
  const { traceId, format } = await call('browser_diagnostics', { action: 'startTrace' });
  assert.equal(format, 'web-performance');
  const next = await call('browser_diagnostics', { action: 'startTrace' });
  assert.equal(next.traceId, traceId);
  const { file, summary } = await call('browser_diagnostics', { action: 'stopTrace', traceId });
  assert.equal(summary.documents, 1);
  const artifact = await controller.call(owner, 'browser_artifact', { args: { action: 'read', fileId: file.fileId } });
  const result = JSON.parse(artifact.text);
  assert.equal(result.format, 'web-performance');
  assert.equal(result.documents[0].entries.length, 1);
});

test('failed Chrome trace startup closes the timeline and allows a new trace on the same grant', async (t) => {
  let refused = true;
  let closed = 0;
  const ports = {
    performance: {
      open: async () => async () => {
        closed++;
        return [];
      },
    },
    engineTrace: async () => {
      if (refused) throw new Error('Tracing already active');
      return { stop: async () => ({ traceEvents: [] }) };
    },
  };
  const { call } = await controllerFixture(t, ports);
  await assert.rejects(call('browser_diagnostics', { action: 'startTrace' }), /Tracing already active/);
  assert.equal(closed, 1);
  refused = false;
  const { traceId } = await call('browser_diagnostics', { action: 'startTrace' });
  const { file } = await call('browser_diagnostics', { action: 'stopTrace', traceId, saveAs: '...' });
  assert.equal(file.filename, 'performance.json');
  assert.equal(closed, 2);
});

test('IndexedDB primary, compound and index keys and JSON storage strings mask sensitive values', async (t) => {
  const read = {
    key: ['visible', 'compound-secret'],
    keyPath: ['account.id', 'account.cardNumber'],
    indexKey: 'index-secret',
    indexKeyPath: 'privateKey',
    value: { password: { value: 'object-secret' }, text: '{"token":{"value":"embedded-secret"}}' },
  };
  const ports = {
    siteStorage: async (_scope, { action, area }) => {
      if (area === 'local') return { value: '{"token":{"value":"string-secret"}}' };
      if (action === 'set') return { key: 'write-secret', keyPath: 'cardNumber', written: true };
      if (action === 'get') return { found: false };
      return {
        entries: [
          read,
          { key: '4111111111111111', keyPath: null, value: 'visible' },
          { key: [4111111111111111, 42], keyPath: null, value: 'numeric key' },
        ],
      };
    },
  };
  const { call } = await controllerFixture(t, ports);
  const target = { area: 'indexedDB', database: 'db', store: 'store' };
  const { entries } = await call('browser_storage', { ...target, action: 'list' });
  assert.deepEqual(entries[0].key, ['visible', '[redacted]']);
  assert.equal(entries[0].indexKey, '[redacted]');
  assert.equal(entries[0].value.password, '[redacted]');
  assert.equal(entries[1].key, '[redacted]');
  assert.deepEqual(entries[2].key, ['[redacted]', 42]);
  assert.ok(!JSON.stringify(entries).includes('-secret'));
  assert.equal((await call('browser_storage', { ...target, action: 'set', json: '{}' })).key, '[redacted]');
  assert.equal((await call('browser_storage', { ...target, action: 'get', idbKey: '9' })).found, false);
  const local = await call('browser_storage', { area: 'local', action: 'get', key: 'settings' });
  assert.equal(local.value, '{"token":"[redacted]"}');
});

test('a replacement share waits for device retirement and cannot read a previous agent’s state', async (t) => {
  const retiring = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let current;
  const handle = {
    status: () => ({ active: true, applied: ['timezone'] }),
    set: async () => ({ active: true, applied: ['timezone'] }),
  };
  const emulation = {
    current: () => current,
    async open() {
      current = handle;
      return {
        value: handle,
        dispose: async () => {
          entered.resolve();
          await retiring.promise;
          current = undefined;
        },
      };
    },
  };
  const { call, controller } = await controllerFixture(t, { emulation });
  await call('browser_emulate', { action: 'set', timezone: 'Europe/Paris' });
  const next = 'replacement';
  controller.connect(next, 'Replacement sidebar');
  await controller.share({ owner: next, panel: next, tabId, origin, transfer: true });
  await entered.promise;
  let resolved = false;
  const status = controller.call(next, 'browser_emulate', { args: { tabId, action: 'status' } }).then((reply) => {
    resolved = true;
    return reply;
  });
  await setImmediate();
  retiring.resolve();
  assert.equal(resolved, false);
  assert.equal((await status).active, false);
});

test('ending a trace retires its recorder and a failed save can retry the collected data', async (t) => {
  const { files, ...ports } = developerPorts();
  let refused = true;
  let captureFails = false;
  let stopped = 0;
  const { call } = await controllerFixture(t, {
    ...ports,
    performance: { open: async () => async () => [] },
    engineTrace: async () => ({
      stop: async () => {
        stopped++;
        if (captureFails) throw new Error('Capture lost');
        return { traceEvents: [] };
      },
    }),
    files: {
      async saveGenerated(scope, payload, format) {
        assert.equal(scope.documentId, 'root');
        assert.equal(scope.origin, origin);
        if (refused) throw new Error('Download refused');
        return files.saveGenerated(scope, payload, format);
      },
    },
  });
  const invoke = (action, fields) => call('browser_diagnostics', { action, ...fields });
  const { traceId } = await invoke('startTrace');
  await assert.rejects(invoke('stopTrace', { traceId, output: 'file' }), /Download refused/);
  assert.equal((await invoke('traceStatus', { traceId })).savePending, true);
  assert.equal((await invoke('traceStatus', { traceId })).active, false);
  refused = false;
  assert.equal((await invoke('stopTrace', { traceId, output: 'file' })).file.complete, true);
  assert.equal(stopped, 1);
  refused = true;
  const toDiscard = await invoke('startTrace');
  await assert.rejects(invoke('stopTrace', { traceId: toDiscard.traceId, output: 'file' }), /Download refused/);
  assert.equal((await invoke('discardTrace', { traceId: toDiscard.traceId })).discarded, true);
  const failed = await invoke('startTrace');
  captureFails = true;
  await assert.rejects(invoke('stopTrace', { traceId: failed.traceId }), /Capture lost/);
  await assert.rejects(invoke('traceStatus', { traceId: failed.traceId }), /no longer active/);
});
