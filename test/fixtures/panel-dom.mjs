// jsdom loads the browser panel markup with scripts inactive. The shared fixture
// supplies transport and clock fakes and does not stub any layout APIs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { JSDOM } from 'jsdom';

export const settle = () => setImmediate();

export function globals(t, values) {
  const originals = Object.entries(values).map(([name, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    return [name, descriptor];
  });
  t.after(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
}

export function storageChangeEvent() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (changes, area) => listeners.forEach((listener) => listener(changes, area)),
  };
}

export async function panelDom(t, browser) {
  const html = await readFile(new URL(`../../src/${browser}/panel.html`, import.meta.url), 'utf8');
  const { window } = new JSDOM(html, {
    url: `${browser === 'chrome' ? 'chrome' : 'moz'}-extension://test-id/panel.html`,
  });
  const { document } = window;
  const node = (id) => document.getElementById(id);
  t.after(() => window.close());
  return {
    window,
    document,
    node,
    click: (id) => node(id).click(),
    event: (id, type) => node(id).dispatchEvent(new window.Event(type, { bubbles: true, cancelable: true })),
    key: (id, key, options) =>
      node(id).dispatchEvent(new window.KeyboardEvent('keydown', { key, cancelable: true, ...options })),
    text: (id) => node(id).textContent.trim(),
  };
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function panelClock(t) {
  const timers = new Map();
  const intervals = new Map();
  let id = 0;
  const add = (list, callback, delay) => {
    list.set(++id, { callback, delay });
    return id;
  };
  const setTimeout = (callback, delay) => add(timers, callback, delay);
  const timeout = t.mock.method(AbortSignal, 'timeout', (delay) => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(new DOMException('Timed out', 'TimeoutError')), delay);
    return abort.signal;
  });
  return {
    timeout,
    setTimeout,
    clearTimeout: (timer) => timers.delete(timer),
    setRefreshInterval: (callback, delay) => add(intervals, callback, delay),
    async run(delay) {
      const scheduled = [...timers].filter(([, timer]) => timer.delay === delay);
      for (const [timer, { callback }] of scheduled) {
        timers.delete(timer);
        void callback();
      }
      await settle();
      return scheduled.length;
    },
    tickInterval(delay) {
      const scheduled = [...intervals.values()].find((interval) => interval.delay === delay);
      assert.ok(scheduled, `Expected a ${delay} ms interval`);
      scheduled.callback();
    },
  };
}

export const ownedTab = {
  id: 17,
  title: 'Fixture tab',
  origin: 'https://fixture.test',
  owner: 'sidebar',
  attachments: [],
};

export const savedKey = {
  id: 'saved-1',
  name: 'Work key',
  provider: 'openai',
  endpoint: 'https://api.openai.com/v1/chat/completions',
  model: 'fixture-model',
  storage: 'session',
  ready: true,
};

export function savedKeys(entries = [savedKey], overrides = {}) {
  return { persistent: false, defaultId: entries[0]?.id, entries, ...overrides };
}

export function panelState(overrides = {}) {
  return {
    active: ownedTab,
    panel: 'sidebar',
    requests: [],
    approvals: [],
    activity: [],
    nativeStatus: 'Disconnected',
    nativeEnabled: false,
    companionProfile: '',
    ...overrides,
  };
}

export function panelChannel(handle) {
  const channels = [];
  const messages = [];
  function connect() {
    let onMessage;
    let onClose;
    const channel = {
      onMessage: (listener) => (onMessage = listener),
      onClose: (listener) => (onClose = listener),
      receive: (message) => onMessage(message),
      close: () => onClose(),
      post(message) {
        messages.push(message);
        handle(message, channel.receive);
      },
    };
    channels.push(channel);
    return channel;
  }
  return { channels, messages, connect };
}
