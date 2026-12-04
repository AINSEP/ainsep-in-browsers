import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';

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
    cleanup: ({ send }) => send('Input.cancelDragging'),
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
