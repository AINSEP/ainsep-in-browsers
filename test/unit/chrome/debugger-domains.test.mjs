import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { metadataNetworkSettings } from '../../../src/chrome/debugger-domains.js';

const tabId = 7;
const domains = ['Runtime', 'Network', 'Page'];
const mainFrame = 'root';

function events() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => {
      for (const listener of listeners) listener(...args);
    },
  };
}

function fixture(reply = () => undefined) {
  const onEvent = events();
  const onDetach = events();
  const commands = [];
  const api = {
    debugger: {
      onEvent,
      onDetach,
      async attach() {},
      async detach() {},
      async sendCommand({ sessionId }, method, params) {
        commands.push({ sessionId, method, params });
        const result = await reply({ method, params, sessionId });
        return result ?? { targetInfo: { targetId: sessionId } };
      },
    },
  };
  return {
    acquire: (kind) => acquireDebugger(api, { tabId, kind }),
    commandNames: () => commands.map(({ method }) => method),
    commands,
    emit: (method, params, sessionId) => onEvent.emit({ tabId, sessionId }, method, params),
    detach: () => onDetach.emit({ tabId }),
  };
}

function announce(emit, sessionId, { type, parent }) {
  emit('Target.attachedToTarget', { sessionId, targetInfo: { targetId: sessionId, type } }, parent);
}

function context(id, uniqueId, frameId = mainFrame) {
  return { context: { id, uniqueId, auxData: { frameId, isDefault: true } } };
}

for (const first of ['log', 'operation']) {
  test(`Runtime, Network and Page survive when the ${first} feature releases first`, async () => {
    const { acquire, commandNames, emit } = fixture();
    const log = await acquire('log');
    const operation = await acquire('operation');
    const holdLog = domains.map((name) => log.acquireDomain(name));
    const holdOperation = domains.map((name) => operation.acquireDomain(name));
    await Promise.all([...holdLog, ...holdOperation].map(({ ready }) => ready));
    emit('Runtime.executionContextCreated', context(1, 'main'));
    const [releasing, remaining] = first === 'log' ? [log, operation] : [operation, log];
    await releasing.close();
    assert.deepEqual(
      commandNames(),
      domains.map((name) => `${name}.enable`),
    );
    assert.equal(remaining.contexts.mainWorld(mainFrame), 'main');
    await remaining.close();
    assert.deepEqual(
      commandNames().slice(3),
      domains.map((name) => `${name}.disable`),
    );
    assert.equal(remaining.contexts.byId(1), undefined);
  });
}

test('the shared registry tracks replacements and ignores stale context-destroy events', async () => {
  const { acquire, emit } = fixture();
  const lease = await acquire('operation');
  const runtime = lease.acquireDomain('Runtime');
  await runtime.ready;
  emit('Runtime.executionContextCreated', context(1, 'first'));
  emit('Runtime.executionContextCreated', context(2, 'second'));
  emit('Runtime.executionContextCreated', context(1, 'replacement'));
  emit('Runtime.executionContextDestroyed', { executionContextId: 1, executionContextUniqueId: 'first' });
  assert.equal(lease.contexts.mainWorld(mainFrame), 'replacement');
  emit('Runtime.executionContextDestroyed', { executionContextId: 1, executionContextUniqueId: 'replacement' });
  assert.equal(lease.contexts.mainWorld(mainFrame), 'second');
  emit('Runtime.executionContextsCleared');
  assert.equal(lease.contexts.mainWorld(mainFrame), undefined);
  await lease.close();
});

test('Network merges buffer requests and applies changes without disabling a surviving consumer', async () => {
  const { acquire, commands } = fixture();
  const log = await acquire('log');
  const operation = await acquire('operation');
  const metadata = operation.acquireDomain('Network', metadataNetworkSettings);
  const defaults = log.acquireDomain('Network');
  const custom = log.acquireDomain('Network', {
    maxTotalBufferSize: 200,
    maxResourceBufferSize: 100,
    reportDirectSocketTraffic: true,
    enableDurableMessages: true,
  });
  await Promise.all([metadata.ready, defaults.ready, custom.ready]);
  await custom.release();
  await defaults.release();
  await metadata.release();
  assert.deepEqual(
    commands.map(({ method, params }) => [method, params]),
    [
      ['Network.enable', metadataNetworkSettings],
      ['Network.enable', undefined],
      [
        'Network.enable',
        {
          maxTotalBufferSize: 200,
          maxResourceBufferSize: 100,
          reportDirectSocketTraffic: true,
          enableDurableMessages: true,
        },
      ],
      ['Network.enable', undefined],
      ['Network.enable', metadataNetworkSettings],
      ['Network.disable', undefined],
    ],
  );
  await Promise.all([log.close(), operation.close()]);
});

test('a failed enable releases its reservation and a later hold can retry', async () => {
  let failure = true;
  const { acquire, commandNames, emit } = fixture(({ method }) => {
    if (failure && method === 'Runtime.enable') {
      failure = false;
      emit('Runtime.executionContextCreated', context(1, 'stale'));
      throw new Error('Enable failed');
    }
  });
  const lease = await acquire('operation');
  const attempt = lease.acquireDomain('Runtime');
  await assert.rejects(attempt.ready, /Enable failed/);
  await attempt.release();
  assert.equal(lease.contexts.byId(1), undefined);
  await lease.acquireDomain('Runtime').ready;
  await lease.close();
  assert.deepEqual(commandNames(), ['Runtime.enable', 'Runtime.enable', 'Runtime.disable']);
});

test('an unexpected detach invalidates both features without affecting a new attachment', async () => {
  const enabling = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const { acquire, emit, detach, commandNames } = fixture(({ method }) => {
    if (method === 'Page.enable' && !enabling.settled) {
      enabling.settled = true;
      enabling.resolve();
      return reply.promise;
    }
  });
  const log = await acquire('log');
  const operation = await acquire('operation');
  const runtime = log.acquireDomain('Runtime');
  const network = log.acquireDomain('Network');
  await Promise.all([runtime.ready, network.ready]);
  const page = operation.acquireDomain('Page');
  await enabling.promise;
  emit('Runtime.executionContextCreated', context(1, 'stale'));
  detach();
  assert.throws(log.check, /session ended/);
  assert.throws(operation.check, /session ended/);
  assert.equal(log.contexts.byId(1), undefined);
  const next = await acquire('operation');
  assert.equal(next.contexts.byId(1), undefined);
  const nextPage = next.acquireDomain('Page');
  await nextPage.ready;
  reply.resolve();
  await assert.rejects(page.ready, /target ended/);
  await Promise.all([log.close(), operation.close(), page.release(), runtime.release(), network.release()]);
  assert.deepEqual(commandNames(), ['Runtime.enable', 'Network.enable', 'Page.enable', 'Page.enable']);
  await next.close();
  assert.equal(commandNames().at(-1), 'Page.disable');
});

test('child subscriptions merge their filter and route nested target events by sessionId', async () => {
  const { acquire, commands, emit } = fixture();
  const log = await acquire('log');
  const watch = await acquire('watch');
  const seen = [];
  let worker;
  const visited = new Map();
  const frames = log.watchTargets(['iframe'], (child) => {
    visited.set(child.sessionId, child);
    return child.listen((method) => seen.push([child.sessionId, method]));
  });
  await frames.ready;
  announce(emit, 'parent', { type: 'iframe' });
  await settle();
  const workers = watch.watchTargets(['iframe', 'worker'], (child) => {
    if (child.info.type === 'worker') worker = child;
    return child.listen((method) => seen.push(['watch', child.sessionId, method]));
  });
  await workers.ready;
  announce(emit, 'worker', { type: 'worker', parent: 'parent' });
  announce(emit, 'unrequested', { type: 'service_worker' });
  announce(emit, 'parent', { type: 'iframe' });
  await settle();
  seen.length = 0;
  emit('Runtime.executionContextCreated', context(1, 'child'), 'parent');
  emit('Runtime.executionContextCreated', { context: { id: 1, uniqueId: 'worker-global' } }, 'worker');
  emit('Network.loadingFinished', {}, 'worker');
  emit('Network.loadingFinished', {}, 'unrequested');
  assert.deepEqual(seen, [
    ['parent', 'Runtime.executionContextCreated'],
    ['watch', 'parent', 'Runtime.executionContextCreated'],
    ['watch', 'worker', 'Runtime.executionContextCreated'],
    ['watch', 'worker', 'Network.loadingFinished'],
  ]);
  assert.equal(visited.get('parent').domains.contextRegistry.byId(1).uniqueId, 'child');
  assert.equal(worker.domains.contextRegistry.byId(1).uniqueId, 'worker-global');
  assert.equal(log.contexts.byId(1), undefined);
  await frames.release();
  emit('Target.detachedFromTarget', { sessionId: 'parent' });
  assert.equal(visited.get('parent').domains.contextRegistry.byId(1), undefined);
  assert.throws(() => visited.get('parent').send('Runtime.enable'), /target ended/);
  emit('Network.loadingFinished', {}, 'worker');
  assert.equal(seen.length, 4);
  await workers.release();
  const filters = commands
    .filter(({ method, sessionId }) => method === 'Target.setAutoAttach' && sessionId === undefined)
    .map(({ params }) => params.filter);
  assert.deepEqual(filters, [
    [{ type: 'iframe' }, { exclude: true }],
    [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }],
    [{ exclude: true }],
  ]);
  await Promise.all([log.close(), watch.close()]);
});

test('older Chrome cannot accidentally enable a child domain on the root debugger', async () => {
  const { acquire, emit, commandNames } = fixture(({ method }) => {
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'root' } };
  });
  const log = await acquire('log');
  const children = log.watchTargets(['worker'], () => assert.fail('Visiting a child whose session was ignored'));
  await children.ready;
  announce(emit, 'worker', { type: 'worker' });
  await settle();
  assert.equal(children.partial(), true);
  assert.deepEqual(commandNames(), ['Target.setAutoAttach', 'Target.getTargetInfo']);
  await log.close();
});

test('an unsupported root auto-attach command leaves the page debugger usable', async () => {
  const { acquire, commandNames } = fixture(({ method }) => {
    if (method === 'Target.setAutoAttach') throw Object.assign(new Error('Invalid parameters'), { code: -32602 });
  });
  const log = await acquire('log');
  const empty = log.watchTargets([], () => assert.fail('Unexpected child'));
  await empty.ready;
  await empty.release();
  const child = log.watchTargets(['worker'], () => assert.fail('Unexpected child'));
  await child.ready;
  assert.equal(child.partial(), true);
  await log.acquireDomain('Network').ready;
  await log.close();
  assert.deepEqual(commandNames(), ['Target.setAutoAttach', 'Network.enable', 'Network.disable']);
});

test('a child closed during verification cannot acquire domains and cleanup can observe surviving leases', async () => {
  const probe = Promise.withResolvers();
  const { acquire, emit, commandNames } = fixture(({ method, sessionId }) => {
    if (method === 'Target.getTargetInfo') return probe.promise;
    assert.equal(sessionId, undefined);
  });
  const log = await acquire('log');
  const watch = await acquire('watch');
  const targets = log.watchTargets(['worker'], () => assert.fail('Detached child was visited'));
  await targets.ready;
  announce(emit, 'worker', { type: 'worker' });
  emit('Target.detachedFromTarget', { sessionId: 'worker' });
  probe.resolve({ targetInfo: { targetId: 'worker' } });
  await settle();
  await log.close();
  assert.equal(watch.hasActiveLease('watch'), true);
  assert.equal(watch.hasActiveLease('log'), undefined);
  assert.deepEqual(commandNames(), ['Target.setAutoAttach', 'Target.getTargetInfo', 'Target.setAutoAttach']);
  await watch.close();
});

test('child command failures keep root capture available', async () => {
  const { acquire, emit, commandNames } = fixture(({ sessionId, method }) => {
    if (method === 'Target.getTargetInfo' && sessionId === 'rejected')
      throw new Error('Unexpected property: sessionId');
    if (method === 'Target.setAutoAttach' && sessionId === 'worker')
      throw Object.assign(new Error('Unavailable'), { code: -32601 });
  });
  const log = await acquire('log');
  const targets = log.watchTargets(['worker'], (child) => {
    assert.equal(child.sessionId, 'worker');
    return () => {};
  });
  await targets.ready;
  announce(emit, 'worker', { type: 'worker' });
  await settle();
  assert.equal(targets.partial(), true);
  announce(emit, 'rejected', { type: 'worker' });
  await settle();
  assert.deepEqual(commandNames(), [
    'Target.setAutoAttach',
    'Target.getTargetInfo',
    'Target.setAutoAttach',
    'Target.getTargetInfo',
  ]);
  await log.close();
});

test('a failed child probe or nested filter leaves other child sessions usable', async () => {
  const pending = Promise.withResolvers();
  const { acquire, emit, commands } = fixture(({ sessionId, method }) => {
    if (method === 'Target.getTargetInfo' && sessionId === 'gone') throw new Error('Target closed');
    if (method === 'Target.getTargetInfo' && sessionId === 'closing') return pending.promise;
    if (method === 'Target.setAutoAttach' && sessionId === 'worker') throw new Error('Target cannot have children');
  });
  const log = await acquire('log');
  const seen = [];
  const targets = log.watchTargets(['worker'], (child) =>
    child.listen((method) => seen.push([child.sessionId, method])),
  );
  await targets.ready;
  announce(emit, 'gone', { type: 'worker' });
  announce(emit, 'closing', { type: 'worker' });
  announce(emit, 'worker', { type: 'worker' });
  emit('Target.detachedFromTarget', { sessionId: 'closing' });
  pending.reject(new Error('Target closed'));
  await settle();
  emit('Network.loadingFinished', {}, 'gone');
  emit('Network.loadingFinished', {}, 'worker');
  assert.deepEqual(seen, [['worker', 'Network.loadingFinished']]);
  assert.equal(targets.partial(), false);
  await log.send('Target.getTargetInfo', undefined, 'worker');
  assert.equal(commands.at(-1).sessionId, 'worker');
  await log.close();
});
