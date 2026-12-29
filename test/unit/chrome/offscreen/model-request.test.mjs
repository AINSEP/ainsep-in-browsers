import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createChromeModelRequests, listenForModelRequests } from '../../../../src/chrome/offscreen/model-request.js';

const url = new URL('https://model.example.test');
const disconnected = { message: 'The model connection closed before a reply arrived.' };
const example = { choices: [{ message: { content: 'Fixture reply' } }] };
const getURL = (path) => 'chrome-extension://fixture/' + path;
const backgroundUrl = getURL('platform/background.js');
const offscreenUrl = getURL('platform/offscreen/downloads.html');
const prefix = 'ainsep-model-request:';

function event() {
  const callbacks = [];
  return {
    addListener: (listener) => callbacks.push(listener),
    deliver: (...args) => callbacks.forEach((handler) => handler(...args)),
    count: () => callbacks.length,
  };
}

function connection(name) {
  const client = { name, sender: { url: offscreenUrl }, onMessage: event(), onDisconnect: event() };
  const page = { name, onMessage: event(), onDisconnect: event() };
  const disconnect = () =>
    queueMicrotask(() => {
      client.onDisconnect.deliver();
      page.onDisconnect.deliver();
    });
  Object.assign(client, {
    postMessage: (message) => queueMicrotask(() => page.onMessage.deliver(message)),
    disconnect,
  });
  Object.assign(page, {
    postMessage: (message) => queueMicrotask(() => client.onMessage.deliver(message)),
    disconnect,
  });
  return { client, page };
}

function setup(options = {}) {
  const channels = [];
  const pulse = new Set();
  const runtime = {
    getURL,
    onConnect: event(),
    sendMessage(message) {
      return new Promise((resolve) => {
        offscreen.onMessage.deliver(message, { url: backgroundUrl }, resolve);
      });
    },
  };
  const offscreen = {
    getURL,
    onConnect: event(),
    onMessage: event(),
    connect({ name }) {
      const channel = connection(name);
      channels.push(channel);
      queueMicrotask(() => runtime.onConnect.deliver(channel.client));
      return channel.page;
    },
  };
  listenForModelRequests(offscreen, {
    setInterval(callback, duration) {
      assert.equal(duration, 20_000);
      pulse.add(callback);
      return callback;
    },
    clearInterval: (callback) => pulse.delete(callback),
    ...options,
  });
  return { runtime, offscreen, channels, pulse };
}

test('the offscreen page opens its own model port, keeps it active, and returns the reply once', async () => {
  const provider = Promise.withResolvers();
  const requests = [];
  const { runtime, channels, pulse, offscreen } = setup({
    request: (url, init) => {
      requests.push({ url, init });
      return provider.promise;
    },
  });
  assert.equal(offscreen.onConnect.count(), 0, 'offscreen must never become a receiver of the sidebar port');
  const request = createChromeModelRequests(runtime, async () => {});
  const controller = new AbortController();
  const running = request(url, { signal: controller.signal, credentials: 'omit' });
  await setImmediate();
  const { client } = channels[0];
  assert.ok(client.name.startsWith(prefix));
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
  const { runtime, channels } = setup({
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

  const announce = runtime.sendMessage;
  runtime.sendMessage = async () => {
    throw new Error('The offscreen document closed');
  };
  await assert.rejects(request(url, init), disconnected);

  runtime.sendMessage = async (message) => {
    const sent = announce(message);
    channels.at(-1).client.postMessage = () => {
      throw new Error('The fixture port closed');
    };
    return sent;
  };
  await assert.rejects(request(url, init), disconnected);

  runtime.sendMessage = async (message) => {
    const sent = announce(message);
    const { client, page } = channels.at(-1);
    client.postMessage = () => page.disconnect();
    return sent;
  };
  await assert.rejects(request(url, init), disconnected);
});

test('only the background can ask the offscreen page to open a model connection', () => {
  const { offscreen, channels } = setup();
  for (const [message, sender] of [
    [null, { url: backgroundUrl }],
    [{ type: 'unrelated' }, { url: backgroundUrl }],
    [{ type: 'ainsep-model-request' }, { url: 'https://fixture.test/' }],
  ]) {
    offscreen.onMessage.deliver(message, sender, assert.fail);
  }
  assert.equal(channels.length, 0);
});

test('the worker leaves unrelated ports alone and closes unclaimed model connections from offscreen', async () => {
  const { runtime } = setup();
  createChromeModelRequests(runtime, async () => {});
  const closed = [];
  for (const [name, sender, label] of [
    ['ainsep-panel', { url: offscreenUrl }, 'sidebar'],
    [undefined, { url: offscreenUrl }, 'unnamed'],
    [prefix + 'late', { url: 'https://fixture.test/' }, 'different sender'],
    [prefix + 'late', { url: offscreenUrl }, 'unclaimed model connection'],
  ]) {
    const { client, page } = connection(name);
    page.onDisconnect.addListener(() => closed.push(label));
    runtime.onConnect.deliver({ ...client, sender });
  }
  await setImmediate();
  assert.deepEqual(closed, ['unclaimed model connection']);
});
