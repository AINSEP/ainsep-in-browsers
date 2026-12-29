import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger, bindDebuggerDetach, withDebugger } from '../../../src/chrome/debugger-lease.js';

const tabId = 7;
const target = { tabId };
const busy = /current Chrome debugger activity/;
const ended = /debugger session ended/;

function fixture() {
  const listeners = new Set();
  const calls = [];
  const pending = {};
  const api = {
    debugger: {
      onDetach: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
      async attach(target, version) {
        calls.push(['attach', target, version]);
        await pending.attach;
      },
      async detach(target) {
        calls.push(['detach', target]);
        await pending.detach;
      },
      async sendCommand(target, method) {
        calls.push([method, target]);
      },
    },
  };
  return {
    api,
    acquire: (kind, options) => acquireDebugger(api, { tabId, kind, ...options }),
    emitDetach: (source = target) => [...listeners].forEach((listener) => listener(source)),
    transportCalls: () => calls.filter(([method]) => method === 'attach' || method === 'detach'),
    listeners,
    calls,
    pending,
  };
}

for (const [first, second] of [
  ['watch', 'operation'],
  ['operation', 'watch'],
]) {
  test(`a ${first} can attach first and share with one ${second}`, async () => {
    const { acquire, transportCalls, pending, emitDetach } = fixture();
    const attaching = Promise.withResolvers();
    pending.attach = attaching.promise;
    const firstLease = acquire(first);
    const secondLease = acquire(second);
    await assert.rejects(acquire('operation'), busy);
    await assert.rejects(acquire('watch'), busy);
    await assert.rejects(acquire(), busy);
    assert.deepEqual(transportCalls(), [['attach', target, '1.3']]);
    attaching.resolve();

    const [one, two] = await Promise.all([firstLease, secondLease]);
    emitDetach({ tabId, sessionId: 'child' });
    emitDetach({ tabId: tabId + 1 });
    await one.send('First.command');
    await Promise.all([one.close(), one.close()]);
    assert.throws(() => one.send('First.command'), ended);
    await two.send('Second.command');
    assert.equal(transportCalls().length, 1);
    await two.close();
    assert.deepEqual(transportCalls(), [
      ['attach', target, '1.3'],
      ['detach', target],
    ]);
  });
}

test('a log, a watch and an operation share one session, one lease of each kind', async () => {
  const { acquire, transportCalls } = fixture();
  const log = await acquire('log');
  await assert.rejects(acquire('log'), busy, 'a second log lease waits for the first');
  await assert.rejects(acquire(), busy, 'an exclusive lease cannot join a shared session');
  const watch = await acquire('watch');
  const operation = await acquire('operation');
  await assert.rejects(acquire('operation'), busy, 'a second operation waits for the first');
  await Promise.all([watch.close(), operation.close()]);
  const next = await acquire('operation');
  await next.send('Runtime.evaluate');
  await next.close();
  assert.deepEqual(transportCalls(), [['attach', target, '1.3']], 'the log lease keeps one attached session');
  await log.close();
  assert.deepEqual(transportCalls().at(-1), ['detach', target], 'the last lease detaches');
});

test('a lease cannot join a session whose only lease is closing or exclusive', async () => {
  const { acquire, pending, transportCalls } = fixture();
  const exclusive = await acquire();
  await assert.rejects(acquire('log'), busy, 'an exclusive session admits no log');
  await exclusive.close();
  const detaching = Promise.withResolvers();
  pending.detach = detaching.promise;
  const log = await acquire('log');
  const closing = log.close();
  await assert.rejects(acquire('operation'), busy, 'a closing log admits no operation');
  detaching.resolve();
  await closing;
  assert.equal(transportCalls().length, 4);
});

test('an exclusive lease rejects a watch and holds the tab until detach settles', async () => {
  const { acquire, pending, emitDetach, listeners, transportCalls } = fixture();
  const detaching = Promise.withResolvers();
  pending.detach = detaching.promise;
  const exclusive = await acquire();
  await assert.rejects(acquire('watch'), busy);
  const closing = exclusive.close();
  await Promise.resolve();
  await assert.rejects(acquire('operation'), busy);
  emitDetach();
  await assert.rejects(acquire('watch'), busy);
  detaching.reject(new Error('Chrome already detached'));
  await closing;
  assert.equal(listeners.size, 0);
  delete pending.detach;
  await (await acquire('watch')).close();
  assert.equal(transportCalls().length, 4);
});

test('failed shared attach removes both reservations and allows a fresh attach', async () => {
  const { acquire, listeners, pending, transportCalls } = fixture();
  const attaching = Promise.withResolvers();
  pending.attach = attaching.promise;
  const watch = acquire('watch');
  const operation = acquire('operation');
  const failure = new Error('Could not attach');
  attaching.reject(failure);
  await Promise.all([assert.rejects(watch, failure), assert.rejects(operation, failure)]);
  assert.equal(listeners.size, 0);
  delete pending.attach;
  await (await acquire()).close();
  assert.deepEqual(transportCalls(), [
    ['attach', target, '1.3'],
    ['attach', target, '1.3'],
    ['detach', target],
  ]);
});

test('aborting during a shared attach closes only the cancelled lease', async () => {
  const { acquire, pending, transportCalls } = fixture();
  const attaching = Promise.withResolvers();
  pending.attach = attaching.promise;
  const abort = new AbortController();
  const watch = acquire('watch', { signal: abort.signal });
  const operation = acquire('operation');
  abort.abort(new Error('Watch was cancelled'));
  attaching.resolve();
  await assert.rejects(watch, /Watch was cancelled/);

  const input = await operation;
  await input.send('Input.dispatchKeyEvent');
  assert.equal(transportCalls().length, 1);
  await input.close();
  assert.equal(transportCalls().length, 2);
});

test('aborting the last lease during attach detaches only after Chrome attaches', async () => {
  const { acquire, pending, transportCalls } = fixture();
  const attaching = Promise.withResolvers();
  pending.attach = attaching.promise;
  const abort = new AbortController();
  const operation = acquire('operation', { signal: abort.signal });
  abort.abort(new Error('Operation was cancelled'));
  await assert.rejects(acquire('watch'), busy);
  assert.deepEqual(transportCalls(), [['attach', target, '1.3']]);
  attaching.resolve();
  await assert.rejects(operation, /Operation was cancelled/);
  assert.deepEqual(transportCalls(), [
    ['attach', target, '1.3'],
    ['detach', target],
  ]);
});

test('a late attach reply cannot detach a replacement after Chrome reports external detach', async () => {
  const { acquire, pending, emitDetach, transportCalls } = fixture();
  const attaching = Promise.withResolvers();
  pending.attach = attaching.promise;
  const watch = acquire('watch');
  await Promise.resolve();
  emitDetach();
  delete pending.attach;
  const replacement = await acquire('operation');
  attaching.resolve();
  await assert.rejects(watch, ended);
  assert.equal(transportCalls().length, 2);
  await replacement.close();
  assert.deepEqual(transportCalls().at(-1), ['detach', target]);
});

test('an aborted operation cleans up once while the watch stays attached', async () => {
  const { acquire, calls } = fixture();
  const watch = await acquire('watch');
  const abort = new AbortController();
  const operation = await acquire('operation', {
    signal: abort.signal,
    cleanup: ({ send, hasActiveLease }) => {
      assert.equal(hasActiveLease('watch'), true);
      assert.equal(hasActiveLease('operation'), false);
      return send('Input.cancelDragging');
    },
  });
  abort.abort(new Error('Cancelled'));
  assert.throws(() => operation.send('Input.dispatchMouseEvent'), /Cancelled/);
  await operation.close();
  await watch.send('Page.handleJavaScriptDialog');
  await watch.close();
  assert.deepEqual(
    calls.map(([method]) => method),
    ['attach', 'Input.cancelDragging', 'Page.handleJavaScriptDialog', 'detach'],
  );
});

test('external detach retires both leases and stale cleanup cannot reach a replacement', async () => {
  const { acquire, emitDetach, listeners, calls, transportCalls } = fixture();
  const cleanupStarted = Promise.withResolvers();
  const resumeCleanup = Promise.withResolvers();
  const watch = await acquire('watch');
  const operation = await acquire('operation', {
    async cleanup({ send }) {
      cleanupStarted.resolve(send);
      await resumeCleanup.promise;
    },
  });
  const closing = operation.close();
  const cleanupSend = await cleanupStarted.promise;
  emitDetach();
  assert.equal(listeners.size, 0);
  assert.throws(() => watch.send('Page.enable'), ended);
  assert.throws(() => operation.send('Input.dispatchMouseEvent'), ended);

  const next = await acquire('operation');
  assert.throws(() => cleanupSend('Input.cancelDragging'), ended);
  resumeCleanup.resolve();
  await Promise.all([closing, watch.close()]);
  await next.send('Input.dispatchMouseEvent');
  assert.equal(
    calls.some(([method]) => method === 'Input.cancelDragging'),
    false,
  );
  assert.equal(transportCalls().length, 2);
  await next.close();
  assert.deepEqual(transportCalls().at(-1), ['detach', target]);
  assert.equal(listeners.size, 0);
});

test('a timed-out cleanup cannot send while a watch still owns the transport', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { acquire, transportCalls } = fixture();
  const watch = await acquire('watch');
  const cleanupStarted = Promise.withResolvers();
  const operation = await acquire('operation', {
    cleanup({ send }) {
      cleanupStarted.resolve(send);
      return new Promise(() => {});
    },
  });
  const closing = operation.close();
  const cleanupSend = await cleanupStarted.promise;
  t.mock.timers.tick(500);
  await closing;
  assert.throws(() => cleanupSend('Input.cancelDragging'), ended);
  await watch.send('Page.handleJavaScriptDialog');
  assert.equal(transportCalls().length, 1);
  await watch.close();
});

test('the shared detach listener binds once and ignores untracked or child targets', async () => {
  const { api, acquire, emitDetach, listeners, transportCalls } = fixture();
  bindDebuggerDetach(api);
  bindDebuggerDetach(api);
  emitDetach();
  assert.equal(listeners.size, 1, 'binding before any lease registers only one event listener');
  const lease = await acquire();
  emitDetach({ tabId: tabId + 1 });
  emitDetach({ tabId, sessionId: 'child' });
  await lease.send('Page.getFrameTree');
  emitDetach();
  assert.throws(() => lease.check(), ended, 'only a root detach for the leased tab closes the lease');
  await lease.close();
  assert.deepEqual(transportCalls(), [['attach', target, '1.3']], 'Chrome already detached the transport');
  assert.equal(listeners.size, 1, 'the shared listener stays registered');
});

test('an external detach arriving before the scheduled detach skips the redundant command', async () => {
  const { acquire, emitDetach, transportCalls, listeners } = fixture();
  const lease = await acquire();
  const closing = lease.close();
  // The release enters detach and yields to the already-resolved attach promise.
  await Promise.resolve();
  emitDetach();
  await closing;
  assert.deepEqual(transportCalls(), [['attach', target, '1.3']], 'a detached transport receives no detach command');
  assert.equal(listeners.size, 0, 'the standalone detach listener is removed');
});

test('an attach failure after external detach cannot forget the replacement lease', async () => {
  const { acquire, emitDetach, pending, transportCalls } = fixture();
  const attaching = Promise.withResolvers();
  pending.attach = attaching.promise;
  const stale = acquire();
  const failure = new Error('Chrome rejected the retired attach.');
  const rejected = assert.rejects(stale, failure, 'report the failure for the retired attach');
  await Promise.resolve();
  emitDetach();
  delete pending.attach;
  const replacement = await acquire();
  attaching.reject(failure);
  await rejected;
  await assert.rejects(acquire(), busy, 'the replacement still owns the debugger');
  await replacement.close();
  assert.deepEqual(
    transportCalls().map(([method]) => method),
    ['attach', 'attach', 'detach'],
    'the replacement alone detaches the live transport',
  );
});

const foreignFrame = new Error('Cannot access a chrome-extension:// URL of different extension');
const foreignFrameAdvice = /^Another extension has a frame in this page.*turn the extension off for this site/;

test('another extension’s frame gives an error that says what to do', async () => {
  const { api, acquire, pending } = fixture();
  pending.attach = Promise.reject(foreignFrame);
  await assert.rejects(acquire(), { message: foreignFrameAdvice, cause: foreignFrame });
  delete pending.attach;
  const lease = await acquire();
  api.debugger.sendCommand = async () => {
    throw foreignFrame;
  };
  await assert.rejects(lease.send('Page.enable'), { message: foreignFrameAdvice, cause: foreignFrame });
  await lease.close();
});

test('a refused detach does not block the next session', async () => {
  const { api, acquire, pending, transportCalls } = fixture();
  let attached = false;
  api.debugger.attach = async () => {
    if (attached) throw new Error('Another debugger is already attached to the tab with id: 7.');
    attached = true;
  };
  const { detach } = api.debugger;
  api.debugger.detach = async (source) => {
    await detach(source);
    attached = false;
  };
  const watch = await acquire('watch');
  pending.detach = Promise.reject(foreignFrame);
  await watch.close();
  assert.equal(attached, true, 'Chrome kept the attachment');
  await assert.rejects(acquire(), { message: foreignFrameAdvice }, 'the frame is still in the page');
  delete pending.detach;
  const lease = await acquire();
  assert.equal(transportCalls().length, 3, 'the leftover attachment is detached first');
  await lease.close();
  assert.equal(attached, false);
});

test('a cancelled operation stops waiting for a reply Chrome never sends while a log stays attached', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, acquire, transportCalls } = fixture();
  const log = await acquire('log');
  const started = Promise.withResolvers();
  const abort = new AbortController();
  const scope = { tabId, kind: 'operation', signal: abort.signal };
  const running = withDebugger(api, scope, () => {
    started.resolve();
    return new Promise(() => {});
  });
  const rejected = assert.rejects(running, /Cancelled by the caller/, 'report the cancellation');
  await started.promise;
  // Let the operation begin waiting before the caller gives up.
  await new Promise((resolve) => setImmediate(resolve));
  abort.abort(new Error('Cancelled by the caller'));
  t.mock.timers.tick(1000);
  await rejected;

  assert.equal(await withDebugger(api, { tabId, kind: 'operation' }, async () => 'next'), 'next');
  assert.equal(transportCalls().length, 1, 'the log keeps the debugger attached');
  await log.close();
});

test('a cancelled operation still reports a reply that arrives while it is closing', async () => {
  const { api } = fixture();
  const reply = Promise.withResolvers();
  const abort = new AbortController();
  const running = withDebugger(api, { tabId, kind: 'operation', signal: abort.signal }, () => reply.promise);
  await new Promise((resolve) => setImmediate(resolve));
  abort.abort(new Error('The page changed'));
  reply.reject(new Error('Chrome may have received a button press.'));
  await assert.rejects(running, /may have received a button press/);
});

test('cancellation before the reply waiter subscribes still starts the grace period', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { api, acquire, transportCalls } = fixture();
  const watch = await acquire('watch');
  const started = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const abort = new AbortController();
  const reason = new Error('The page changed before Chrome answered.');
  const running = withDebugger(api, { tabId, kind: 'operation', signal: abort.signal }, () => {
    abort.abort(reason);
    started.resolve();
    return reply.promise;
  });
  await started.promise;
  t.mock.timers.tick(1000);
  const outcome = Promise.race([running.catch((error) => error), new Promise((resolve) => setImmediate(resolve))]);
  try {
    assert.equal(await outcome, reason, 'the operation should reject while the shared debugger remains attached');
    assert.deepEqual(transportCalls(), [['attach', target, '1.3']]);
  } finally {
    reply.resolve();
    await running.catch(() => {});
    await watch.close();
  }
});

test('shared debugger recovery coalesces across leases and accepts follow-up calls after detach', async () => {
  const { acquire, pending, transportCalls } = fixture();
  const log = await acquire('log');
  const routes = await acquire('routes');
  const detaching = Promise.withResolvers();
  pending.detach = detaching.promise;
  const recovery = routes.recover();
  assert.equal(log.recover(), recovery);
  assert.equal(routes.attached(), true);
  await assert.rejects(acquire('watch'), busy);
  detaching.resolve();
  await recovery;
  assert.equal(log.attached(), false);
  await log.recover();
  assert.deepEqual(transportCalls(), [
    ['attach', target, '1.3'],
    ['detach', target],
  ]);
  const replacement = await acquire('operation');
  await replacement.close();
});

test('shared debugger recovery only notifies observers with live leases', async (t) => {
  const { acquire } = fixture();
  const cleaning = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  const closedObserver = t.mock.fn();
  const liveObserver = t.mock.fn(() => new Promise(() => {}));
  const watch = await acquire('watch', {
    onRecovered: closedObserver,
    async cleanup() {
      cleaning.resolve();
      await cleaned.promise;
    },
  });
  const log = await acquire('log', { onRecovered: liveObserver });
  const closing = watch.close();
  try {
    await cleaning.promise;
    await log.recover();
    assert.equal(closedObserver.mock.callCount(), 0);
    assert.equal(liveObserver.mock.callCount(), 1, 'recovery completes even if restoring a live observer stalls');
  } finally {
    cleaned.resolve();
    await closing;
  }
});
