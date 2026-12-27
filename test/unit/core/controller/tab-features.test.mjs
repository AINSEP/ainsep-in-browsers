import assert from 'node:assert/strict';
import test from 'node:test';
import { createTabFeatures } from '../../../../src/core/controller/tab-features.js';

test('feature registration follows the selected lifetime or the grant and closes once', async (t) => {
  const grant = new AbortController();
  const call = new AbortController();
  const document = new AbortController();
  const features = createTabFeatures(grant.signal);
  const disposed = t.mock.fn();
  const done = features.register(() => disposed('call'), call.signal);
  const replaced = features.register(() => disposed('document'), document.signal);
  const released = features.register(() => disposed('grant'));

  call.abort();
  document.abort();
  await Promise.all([done(), replaced()]);
  assert.deepEqual(
    disposed.mock.calls.map((entry) => entry.arguments[0]),
    ['call', 'document'],
  );
  grant.abort();
  await released();
  const late = features.register(() => disposed('registered after release'));
  await late();
  await features.drain();
  assert.deepEqual(
    disposed.mock.calls.map((entry) => entry.arguments[0]),
    ['call', 'document', 'grant', 'registered after release'],
  );
});

test('concurrent starts share one startup, then the feature follows the grant', async (t) => {
  const grant = new AbortController();
  const call = new AbortController();
  const features = createTabFeatures(grant.signal);
  const opened = Promise.withResolvers();
  const dispose = t.mock.fn();
  const create = t.mock.fn(async () => opened.promise);
  const first = features.start('fixture', { create, signal: call.signal });
  const second = features.start('fixture', { create });
  opened.resolve({ value: 7, dispose });
  assert.deepEqual(await Promise.all([first, second]), [7, 7]);
  assert.equal(create.mock.callCount(), 1);
  const [signal] = create.mock.calls[0].arguments;
  call.abort();
  assert.equal(signal.aborted, false);
  assert.equal(dispose.mock.callCount(), 0);
  grant.abort();
  await features.drain();
  assert.equal(signal.aborted, true);
  assert.equal(dispose.mock.callCount(), 1);
});

test('a cancelled join leaves the original startup intact', async (t) => {
  const grant = new AbortController();
  const joining = new AbortController();
  const features = createTabFeatures(grant.signal);
  const opened = Promise.withResolvers();
  const dispose = t.mock.fn();
  const create = () => opened.promise;
  const original = features.start('fixture', { create });
  const cancelled = assert.rejects(features.start('fixture', { create, signal: joining.signal }), /joined call/);
  await Promise.resolve();
  joining.abort(new Error('joined call cancelled'));
  opened.resolve({ value: 'active', dispose });
  assert.equal(await original, 'active');
  await cancelled;
  assert.equal(dispose.mock.callCount(), 0);
  await features.disposer('fixture')();
  assert.equal(dispose.mock.callCount(), 1);
});

test('cancelling before adapter startup leaves no reservation', async (t) => {
  const features = createTabFeatures(new AbortController().signal);
  const call = new AbortController();
  const create = t.mock.fn();
  const cancelled = assert.rejects(features.start('fixture', { create, signal: call.signal }), { name: 'AbortError' });
  await Promise.resolve();
  call.abort();
  await cancelled;
  assert.equal(create.mock.callCount(), 0);
  assert.equal(features.disposer('fixture'), undefined);
});

test('the next grant waits for a cancelled startup and its late cleanup', async (t) => {
  const old = new AbortController();
  const features = createTabFeatures(old.signal);
  const opening = Promise.withResolvers();
  const started = Promise.withResolvers();
  const closing = Promise.withResolvers();
  const disposed = Promise.withResolvers();
  const first = features.start('fixture', {
    async create() {
      started.resolve();
      return opening.promise;
    },
  });
  const rejected = assert.rejects(first, /released/);
  await started.promise;
  old.abort(new Error('released'));
  const next = createTabFeatures(new AbortController().signal, features.drain());
  const nextCreate = t.mock.fn(async () => ({ value: 'replacement', dispose() {} }));
  const replacement = next.start('fixture', { create: nextCreate });
  opening.resolve({
    dispose() {
      disposed.resolve();
      return closing.promise;
    },
  });
  await disposed.promise;
  assert.equal(nextCreate.mock.callCount(), 0);
  closing.reject(new Error('cleanup failed'));
  await rejected;
  assert.equal(await replacement, 'replacement');
  assert.equal(nextCreate.mock.callCount(), 1);
});

test('an adapter failure leaves the key free and an expired feature is closed before reuse', async (t) => {
  const features = createTabFeatures(new AbortController().signal);
  const dispose = t.mock.fn();
  const create = t.mock.fn(async () => ({ value: 7, dispose }));
  create.mock.mockImplementationOnce(async () => {
    throw new Error('start failed');
  });
  await assert.rejects(features.start('fixture', { create }), /start failed/);
  await features.start('fixture', { create });
  const close = features.disposer('fixture');
  await features.start('fixture', { create, reuse: () => false });
  assert.equal(create.mock.callCount(), 3);
  assert.equal(dispose.mock.callCount(), 1);
  await close();
  assert.equal(dispose.mock.callCount(), 1, 'a captured disposer only closes its own entry');
  await features.drain();
  assert.equal(dispose.mock.callCount(), 2);
});

test('a start on a new document waits for the old document watch to close', async (t) => {
  const features = createTabFeatures(new AbortController().signal);
  const document = new AbortController();
  const closed = Promise.withResolvers();
  const create = t.mock.fn(async () => ({ value: 7, dispose: () => closed.promise }));
  await features.start('fixture', { create, lifetime: document.signal });
  document.abort();
  const next = features.start('fixture', { create });
  await Promise.resolve();
  assert.equal(create.mock.callCount(), 1);
  closed.resolve();
  assert.equal(await next, 7);
  assert.equal(create.mock.callCount(), 2);
});

test('feature lookup never returns a handle whose disposal started while awaiting the registry', async () => {
  const grant = new AbortController();
  const registry = createTabFeatures(grant.signal);
  const retiring = Promise.withResolvers();
  await registry.start('fixture', { create: async () => ({ value: 'live', dispose: () => retiring.promise }) });
  const reading = registry.get('fixture');
  await Promise.resolve();
  const closed = registry.disposer('fixture')();
  assert.equal(await reading, undefined);
  assert.equal(await registry.get('fixture'), undefined);
  retiring.resolve();
  await closed;
  grant.abort(new Error('Share ended'));
  await assert.rejects(registry.get('fixture'), /Share ended/);
});
