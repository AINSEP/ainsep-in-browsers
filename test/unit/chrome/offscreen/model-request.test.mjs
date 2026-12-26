import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createChromeModelRequests, listenForModelRequests } from '../../../../src/chrome/offscreen/model-request.js';

const url = new URL('https://model.example.test');
const disconnected = { message: 'The model connection closed before a reply arrived.' };
const example = { choices: [{ message: { content: 'Fixture reply' } }] };
const ownId = 'test-extension';

function event() {
  const callbacks = [];
  return {
    addListener: (listener) => callbacks.push(listener),
    deliver: (message) => callbacks.forEach((handler) => handler(message)),
    count: () => callbacks.length,
  };
}

function connection({ name = 'ainsep-model-request', sender = { id: ownId } } = {}) {
  const client = { onMessage: event(), onDisconnect: event() };
  const page = { name, sender, onMessage: event(), onDisconnect: event() };
  const disconnected = () =>
    queueMicrotask(() => {
      client.onDisconnect.deliver();
      page.onDisconnect.deliver();
    });
  Object.assign(client, {
    postMessage: (message) => queueMicrotask(() => page.onMessage.deliver(message)),
    disconnect: disconnected,
  });
  Object.assign(page, {
    postMessage: (message) => queueMicrotask(() => client.onMessage.deliver(message)),
    disconnect: disconnected,
  });
  return { client, page };
}

function setup(options = {}) {
  const { client, page } = connection();
  const pulse = new Set();
  const runtime = {
    id: ownId,
    onConnect: event(),
    connect({ name }) {
      assert.equal(name, page.name);
      runtime.onConnect.deliver(page);
      return client;
    },
  };
  listenForModelRequests(runtime, {
    setInterval(callback, duration) {
      assert.equal(duration, 20_000);
      pulse.add(callback);
      return callback;
    },
    clearInterval: (callback) => pulse.delete(callback),
    ...options,
  });
  return { runtime, client, page, pulse };
}

test('Chrome offscreen model request keeps the transport active and returns the full reply once', async () => {
  const provider = Promise.withResolvers();
  const requests = [];
  const { runtime, client, pulse } = setup({
    request: (url, init) => {
      requests.push({ url, init });
      return provider.promise;
    },
  });
  const request = createChromeModelRequests(runtime, async () => {});
  const controller = new AbortController();
  const running = request(url, { signal: controller.signal, credentials: 'omit' });
  await setImmediate();
  assert.equal(requests[0].url.href, url.href);
  assert.equal(requests[0].init.credentials, 'omit');
  assert.equal(pulse.size, 1);
  let heartbeat;
  client.onMessage.addListener((message) => {
    heartbeat = message;
  });
  pulse.values().next().value();
  client.postMessage({ url: url.href, init: {} });
  await setImmediate();
  assert.deepEqual(heartbeat, { type: 'pending' });
  assert.equal(requests.length, 1);
  provider.resolve(example);
  assert.deepEqual(await running, example);
  assert.equal(pulse.size, 0);
});

test('Chrome Stop immediately aborts the offscreen fetch and releases its heartbeat', async () => {
  const stopped = Promise.withResolvers();
  const { runtime, pulse } = setup({
    request: (_url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          stopped.resolve();
          reject(signal.reason);
        });
      }),
  });
  const request = createChromeModelRequests(runtime, async () => {});
  const controller = new AbortController();
  const running = request(url, { signal: controller.signal });
  await setImmediate();
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  await stopped.promise;
  await setImmediate();
  assert.equal(pulse.size, 0);
});

test('Chrome model transport handles initialization errors and disconnects', async () => {
  const { runtime, client, page } = setup({
    request: async () => {
      throw new Error('The model provider stopped responding.');
    },
  });
  const controller = new AbortController();
  const init = { signal: controller.signal };
  const request = createChromeModelRequests(runtime, async () => {});
  await assert.rejects(request(url, init), { message: 'The model provider stopped responding.' });

  const before = new AbortController();
  const waiting = createChromeModelRequests(runtime, () => new Promise(() => {}));
  const start = waiting(url, { signal: before.signal });
  before.abort();
  await assert.rejects(start, { name: 'AbortError' });
  await assert.rejects(waiting(url, { signal: before.signal }), { name: 'AbortError' });

  const failing = createChromeModelRequests(runtime, async () => {
    throw new Error('Could not open');
  });
  await assert.rejects(failing(url, init), { message: 'Could not open' });
  client.postMessage = () => {
    throw new Error('Fixture port already disconnected');
  };
  await assert.rejects(request(url, init), disconnected);

  client.postMessage = () => page.disconnect();
  await assert.rejects(request(url, init), disconnected);
});

test('the offscreen model connection ignores foreign, unrelated and tab-backed ports', () => {
  const { runtime } = setup();
  for (const fields of [
    { name: 'another-channel' },
    { sender: null },
    { sender: { id: 'other-extension' } },
    { sender: { id: ownId, tab: { id: 1 } } },
  ]) {
    const { page } = connection(fields);
    runtime.onConnect.deliver(page);
    assert.equal(page.onMessage.count(), 0);
  }
});
