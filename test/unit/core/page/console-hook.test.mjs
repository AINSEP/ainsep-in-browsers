import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { hookPageConsole, relayPageConsole } from '../../../../src/core/page/console-hook.js';

let counter = 0;

function stubGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

// A page window: an event target and a console whose methods record their calls.
function fakePage(t) {
  const target = new EventTarget();
  const document = new EventTarget();
  stubGlobal(t, 'addEventListener', target.addEventListener.bind(target));
  stubGlobal(t, 'document', document);
  const calls = [];
  const pageConsole = { table: 'not a function' };
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'assert', 'trace', 'dir']) {
    pageConsole[method] = function (...args) {
      calls.push([method, this, args]);
    };
  }
  stubGlobal(t, 'console', pageConsole);
  const eventName = `ainsep-test-${++counter}`;
  const entries = [];
  document.addEventListener(eventName, (event) => entries.push(JSON.parse(event.detail)));
  return { target, calls, pageConsole, eventName, entries };
}

function withStack(t, format) {
  const original = Error.prepareStackTrace;
  Error.prepareStackTrace = format;
  t.after(() => {
    Error.prepareStackTrace = original;
  });
}

test('the hook reports console calls once and still calls the page console', (t) => {
  const page = fakePage(t);
  hookPageConsole(page.eventName);
  hookPageConsole(page.eventName);
  assert.equal(page.pageConsole.table, 'not a function');
  const error = new Error('broken');
  page.pageConsole.log('text', 1, { a: [2] }, null, undefined);
  page.pageConsole.warn(error);
  page.pageConsole.info(Object.assign(new Error('bare'), { stack: '' }));
  page.pageConsole.error({ toJSON() {} });
  const cyclic = {};
  cyclic.self = cyclic;
  page.pageConsole.debug(cyclic);
  page.pageConsole.trace('x'.repeat(2500));
  page.pageConsole.assert(true, 'hidden');
  page.pageConsole.assert(false, 'failed', 3);
  assert.deepEqual(
    page.entries.map(({ level, text }) => [level, text.slice(0, 40)]),
    [
      ['log', 'text 1 {"a":[2]} null undefined'],
      ['warning', `Error: broken\n${error.stack}`.slice(0, 40)],
      ['info', 'Error: bare'],
      ['error', '[object Object]'],
      ['debug', '[object Object]'],
      ['other', 'x'.repeat(40)],
      ['error', 'failed 3'],
    ],
  );
  assert.equal(page.entries[5].text.length, 2000, 'long messages are shortened in the page');
  assert.ok(page.entries.every(({ timestamp }) => Number.isFinite(timestamp)));
  assert.deepEqual(
    page.calls.map(([method, self, args]) => [method, self, args.length]),
    [
      ['log', page.pageConsole, 5],
      ['warn', page.pageConsole, 1],
      ['info', page.pageConsole, 1],
      ['error', page.pageConsole, 1],
      ['debug', page.pageConsole, 1],
      ['trace', page.pageConsole, 1],
      ['assert', page.pageConsole, 2],
      ['assert', page.pageConsole, 3],
    ],
  );
});

test('the hook gives maps and sets their type and size', (t) => {
  const page = fakePage(t);
  hookPageConsole(page.eventName);
  page.pageConsole.log(new Map([['a', 1]]), new Set([1, 2]));
  assert.equal(page.entries[0].text, 'Map(1) Set(2)');
});

test('the hook reads the calling script position from a Firefox stack', (t) => {
  const page = fakePage(t);
  hookPageConsole(page.eventName);
  withStack(
    t,
    () => 'caller@moz-extension://hook:1:1\nwrapper@moz-extension://hook:2:1\nrun@https://site.test/app.js:12:5',
  );
  page.pageConsole.log('positioned');
  withStack(t, () => 'one line');
  page.pageConsole.log('unpositioned');
  withStack(t, () => undefined);
  page.pageConsole.log('no stack');
  assert.deepEqual(
    page.entries.map(({ text, url, line }) => ({ text, url, line })),
    [
      { text: 'positioned', url: 'https://site.test/app.js', line: 12 },
      { text: 'unpositioned', url: undefined, line: undefined },
      { text: 'no stack', url: undefined, line: undefined },
    ],
  );
});

test('the hook reports uncaught errors and unhandled rejections', (t) => {
  const page = fakePage(t);
  hookPageConsole(page.eventName);
  const error = new Error('boom');
  page.target.dispatchEvent(
    Object.assign(new Event('error'), {
      error,
      message: 'Uncaught Error: boom',
      filename: 'https://site.test/a.js',
      lineno: 4,
    }),
  );
  page.target.dispatchEvent(
    Object.assign(new Event('error'), { error: null, message: 'Script error.', filename: '', lineno: 0 }),
  );
  page.target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'nope' }));
  assert.equal(page.entries.length, 3, 'forward each exception exactly once');
  const [thrown, opaque, rejected] = page.entries;
  assert.equal(thrown.text, `Error: boom\n${error.stack}`);
  assert.deepEqual(
    { ...thrown, text: undefined, timestamp: undefined },
    { level: 'error', exception: true, text: undefined, url: 'https://site.test/a.js', line: 4, timestamp: undefined },
  );
  assert.equal(opaque.text, 'Script error.');
  assert.deepEqual([rejected.level, rejected.exception, rejected.text], ['error', true, 'Uncaught (in promise) nope']);
});

test('the relay forwards JSON entries to the extension once and ignores other events', async (t) => {
  const target = new EventTarget();
  stubGlobal(t, 'document', target);
  const sent = [];
  let reject = false;
  const runtime = {
    sendMessage: async (message) => {
      sent.push(message);
      if (reject) throw new Error('No receiver');
    },
  };
  stubGlobal(t, 'browser', undefined);
  stubGlobal(t, 'chrome', { runtime });
  const eventName = `ainsep-relay-${++counter}`;
  relayPageConsole(eventName, 'fixture-type');
  relayPageConsole(eventName, 'fixture-type');
  target.dispatchEvent(new CustomEvent(eventName, { detail: '{"text":"hi"}' }));
  target.dispatchEvent(new CustomEvent(eventName, { detail: { text: 'object' } }));
  target.dispatchEvent(new CustomEvent(eventName, { detail: 'not json' }));
  reject = true;
  target.dispatchEvent(new CustomEvent(eventName, { detail: '{"text":"lost"}' }));
  await new Promise((resolve) => setImmediate(resolve));
  reject = false;
  target.dispatchEvent(new CustomEvent(eventName, { detail: '{"text":"recovered"}' }));
  assert.deepEqual(sent, [
    { type: 'fixture-type', entry: { text: 'hi' } },
    { type: 'fixture-type', entry: { text: 'lost' } },
    { type: 'fixture-type', entry: { text: 'recovered' } },
  ]);
});

test('the relay prefers the browser namespace', (t) => {
  const target = new EventTarget();
  stubGlobal(t, 'document', target);
  const sent = [];
  stubGlobal(t, 'browser', { runtime: { sendMessage: async (message) => sent.push(message) } });
  const eventName = `ainsep-relay-${++counter}`;
  relayPageConsole(eventName, 'fixture-type');
  target.dispatchEvent(new CustomEvent(eventName, { detail: '1' }));
  assert.deepEqual(sent, [{ type: 'fixture-type', entry: 1 }]);
});

test('console observation tolerates proxies, nested logs and cross-realm errors and stops on request', (t) => {
  const { eventName, entries, calls, pageConsole, target } = fakePage(t);
  hookPageConsole(eventName, false);
  hookPageConsole(eventName);
  const p = Proxy.revocable({}, {});
  p.revoke();
  pageConsole.log(p.proxy);
  pageConsole.log({
    toJSON() {
      pageConsole.info('nested');
      return 1;
    },
  });
  pageConsole.warn(runInNewContext('new Error("other realm")'));
  assert.equal(calls.length, 4);
  assert.equal(entries.length, 2);
  assert.match(entries[1].text, /other realm/);
  hookPageConsole(eventName, false);
  pageConsole.log('silent');
  target.dispatchEvent(new Event('error'));
  target.dispatchEvent(new Event('unhandledrejection'));
  assert.equal(calls.length, 5);
  assert.equal(entries.length, 2);
});
