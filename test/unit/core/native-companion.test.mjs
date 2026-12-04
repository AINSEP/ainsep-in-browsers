import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { createNativeCompanion } from '../../../src/core/native-companion.js';
import { createChromePorts } from '../../../src/chrome/ports.js';
import { createFirefoxPorts } from '../../../src/firefox/ports.js';
import { bridgeVersion } from '../../../src/protocol/tools.js';

const enabledKey = 'ainsep-companion-enabled';
const profileKey = 'ainsep-companion-profile';

function setup(initial = {}, { platform = 'chrome', get, open, post, rejectSession = false } = {}) {
  const events = new EventEmitter();
  const settings = { ...initial };
  const sessions = new Map();
  const ports = [];
  const changes = [];
  const calls = [];
  let finishCall;
  let reportCheckpoint;
  const buildPorts = platform === 'firefox' ? createFirefoxPorts : createChromePorts;
  const fakeApi = {
    runtime: { connectNative(name) {
      open?.();
      const listeners = new EventEmitter();
      const messages = [];
      const port = {
        name, messages, disconnected: false,
        onDisconnect: { addListener: (listener) => listeners.on('disconnect', listener) },
        onMessage: { addListener: (listener) => listeners.on('message', listener) },
        receive: (message) => listeners.emit('message', message),
        postMessage(message) {
          post?.(message);
          messages.push(message);
        },
        disconnect: () => { port.disconnected = true; listeners.emit('disconnect'); },
      };
      ports.push(port);
      events.emit('port', port);
      return port;
    } },
    storage: { local: { get: get ?? (async (name) => ({ [name]: settings[name] })),
      set: async (values) => Object.assign(settings, values) } },
  };
  const { storage, nativeChannel, capabilities } = buildPorts(fakeApi);
  const native = createNativeCompanion({
    storage, nativeChannel, capabilities,
  }, {
    onChange: () => changes.push(native.status),
    controller: {
      connect: (owner, label) => {
        if (rejectSession) throw new Error('Too many sessions');
        sessions.set(owner, label);
      },
      disconnect: (owner) => sessions.delete(owner),
      call(owner, name, { args, signal, checkpoint, upload } = {}) {
        calls.push({ owner, name, args, ...(upload && { upload }) });
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => events.emit('abort'));
          finishCall = resolve;
          reportCheckpoint = checkpoint;
        });
      },
    },
  });
  return { native, settings, sessions, events, ports, changes, calls, complete: (result) => finishCall(result),
    checkpoint: (entries) => reportCheckpoint(entries.length, entries.at(-1)) };
}

function sayHello(port, confirmsReady = true) {
  port.receive({ type: 'hello', version: bridgeVersion, confirmsReady });
  assert.deepEqual(port.messages[0], { type: 'ready', version: bridgeVersion });
}

test('a requested companion waits for the handshake, releases old sessions, and reconnects', { timeout: 3500 }, async (t) => {
  const { native, settings, events, sessions, changes, calls, complete, checkpoint } = setup();
  t.after(() => native.setEnabled(false));
  await native.restore();
  assert.equal(native.status, 'Disconnected');
  const opening = once(events, 'port');
  await native.setEnabled(true);
  const [first] = await opening;
  assert.equal(settings[enabledKey], true);
  assert.equal(first.name, 'com.ainsep.browser');
  sayHello(first);
  assert.equal(native.status, 'Connecting…');
  first.receive({ type: 'ready-confirmed', version: bridgeVersion });
  assert.equal(native.status, 'Connected');
  first.receive({ type: 'session-start', owner: 'original' });
  first.receive({ type: 'call', owner: 'original', id: 'call', name: 'browser_list_tabs' });
  assert.deepEqual(calls, [{ owner: 'agent:original', name: 'browser_list_tabs', args: {} }],
    'forward validated tool arguments to the controller');
  assert.equal(sessions.get('agent:original'), 'MCP session 1');

  const aborting = once(events, 'abort');
  const reconnecting = once(events, 'port');
  first.disconnect();
  await aborting;
  assert.equal(native.status, 'Reconnecting…');
  assert.equal(sessions.size, 0);
  const [second] = await reconnecting;
  sayHello(second);
  second.receive({ type: 'ready-confirmed', version: bridgeVersion });
  assert.equal(native.status, 'Connected');
  complete({ tabs: [] });
  await Promise.resolve();
  assert.equal(first.messages.length, 1, 'no result is sent down the defunct port');
  assert.equal(second.messages.length, 1, 'no prior call is replayed on the new connection');
  assert.ok(changes.includes('Reconnecting…'));
  first.receive({ type: 'session-start', owner: 'stale' });
  assert.equal(sessions.size, 0);

  second.receive({ type: 'ignored' });
  second.receive({ type: 'session-start', owner: 'new' });
  second.receive({ type: 'call', owner: 'new', id: 'read', name: 'browser_list_tabs' });
  const cancelling = once(events, 'abort');
  second.receive({ type: 'cancel', owner: 'new', id: 'read' });
  await cancelling;
  checkpoint([{ name: 'browser_list_tabs', result: { tabs: [] } }]);
  assert.equal(second.messages.length, 1, 'a cancelled call sends no checkpoint');
  complete({ tabs: [] });
  await Promise.resolve();
  assert.deepEqual(second.messages.at(-1), { type: 'result', id: 'read', result: { tabs: [] } });
  second.receive({ type: 'call', owner: 'new', id: 'invalid', name: 'wrong_tool' });
  assert.match(second.messages.at(-1).error, /not available|unknown/i);
  second.receive({ type: 'session-end', owner: 'new' });
  assert.equal(sessions.size, 0);

  await native.setEnabled(false);
  assert.equal(native.status, 'Disconnected');
  assert.equal(settings[enabledKey], false);
  assert.equal(second.disconnected, true);
});

test('files staged by the companion reach their call and are dropped with a cancel or session end', async (t) => {
  const { native, events, calls } = setup();
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.setEnabled(true);
  const [port] = await opening;
  sayHello(port, false);
  const args = { tabId: 7, ref: '00000000-0000-4000-8000-000000000000:1', paths: ['/files/fixture.txt'] };
  const stage = (id, owner = 'agent') => {
    port.receive({ type: 'upload-file', owner, id, index: 0, name: 'fixture.txt', mimeType: 'text/plain' });
    port.receive({ type: 'upload-chunk', owner, id, index: 0, data: 'Zml4' });
    port.receive({ type: 'upload-chunk', owner, id, index: 0, data: 'dHVyZQ==' });
  };
  const upload = (id) => port.receive({ type: 'call', owner: 'agent', id, name: 'browser_upload', args });
  port.receive({ type: 'session-start', owner: 'agent' });
  stage('staged');
  upload('staged');
  assert.deepEqual(
    calls.at(-1).upload,
    [{ name: 'fixture.txt', mimeType: 'text/plain', data: 'Zml4dHVyZQ==' }],
    'the call receives the reassembled file',
  );
  stage('cancelled');
  port.receive({ type: 'cancel', owner: 'agent', id: 'cancelled' });
  upload('cancelled');
  assert.equal(calls.at(-1).upload, undefined, 'a cancel drops the staged file');
  stage('ended');
  port.receive({ type: 'session-end', owner: 'agent' });
  port.receive({ type: 'session-start', owner: 'agent' });
  upload('ended');
  assert.equal(calls.at(-1).upload, undefined, 'a session end drops its staged files');
  assert.equal(calls.length, 3);
});

test('a new background restores an opted-in named profile and supports old companions', async (t) => {
  const { native, events, settings, ports } = setup({ [enabledKey]: true, [profileKey]: 'work' });
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await Promise.all([native.restore(), native.restore()]);
  const [port] = await opening;
  assert.equal(port.name, 'com.ainsep.browser.work');
  sayHello(port, false);
  assert.equal(native.status, 'Connected');
  assert.equal(ports.length, 1);
  await assert.rejects(native.setProfile('home'), /Disconnect/);
  await Promise.all([native.setEnabled(false), native.setProfile('home')]);
  assert.equal(settings[profileKey], 'home');
  assert.equal(settings[enabledKey], false);
});

test('invalid protocol versions and exhausted reconnects leave the user in control', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { native, events, ports } = setup({}, { platform: 'firefox', rejectSession: true });
  const opening = once(events, 'port');
  await native.setEnabled(true);
  const [first] = await opening;
  assert.equal(first.name, 'com.ainsep.firefox');
  first.receive({ type: 'session-start', owner: 'too-early' });
  sayHello(first);
  first.receive({ type: 'ready-confirmed', version: bridgeVersion });
  first.receive({ type: 'session-start', owner: 'refused' });
  assert.equal(first.messages.at(-1).type, 'session-rejected');

  first.error = { message: 'The Firefox host closed.' };
  first.disconnect();
  for (const wait of [500, 1500, 3500]) {
    const next = once(events, 'port');
    t.mock.timers.tick(wait);
    const [port] = await next;
    if (wait === 500) t.mock.timers.tick(10_000);
    else {
      port.error = { message: 'The Firefox host closed.' };
      port.disconnect();
    }
  }
  assert.equal(native.status, 'The Firefox host closed.');
  assert.equal(native.enabled, true);
  assert.equal(ports.length, 4);
  await native.setEnabled(false);
  const retry = once(events, 'port');
  await native.setEnabled(true);
  const [mismatch] = await retry;
  assert.equal(bridgeVersion, 10);
  mismatch.receive({ type: 'hello', version: 8 });
  assert.equal(native.status, 'Companion version mismatch');
  t.mock.timers.tick(30_000);
  assert.equal(ports.length, 5);
  await native.setEnabled(false);
});

const compoundRef = '00000000-0000-4000-8000-000000000000:1';

for (const [name, args, entries] of [
  ['browser_batch', { steps: [{ name: 'browser_list_tabs', arguments: {} }] },
    [{ name: 'browser_list_tabs', result: { tabs: [] } }]],
  ['browser_fill_form', { tabId: 7, fields: [{ kind: 'check', ref: compoundRef, checked: true }] },
    [{ field: 1, dispatched: true, checked: true }]],
]) {
  test(`${name} checkpoints stay on the owner-correlated native call`, async (t) => {
    const { native, events, checkpoint, complete } = setup({ [enabledKey]: true });
    t.after(() => native.setEnabled(false));
    const opening = once(events, 'port');
    await native.restore();
    const [port] = await opening;
    sayHello(port);
    port.receive({ type: 'ready-confirmed', version: bridgeVersion });
    const owner = 'local-session-id';
    const id = 'compound-call-id';
    port.receive({ type: 'session-start', owner });
    port.receive({ type: 'call', owner, id, name, args });
    checkpoint(entries);
    assert.deepEqual(port.messages.at(-1), { type: 'checkpoint', id, owner, progress: 1, entries });
    const result = { complete: true, entries };
    complete(result);
    await Promise.resolve();
    assert.deepEqual(port.messages.at(-1), { type: 'result', id, result });
    await native.setEnabled(false);
    checkpoint(entries);
    assert.equal(port.messages.length, 3, 'a closed port receives no checkpoint');
  });
}

test('a failed checkpoint write aborts the call through the native disconnect path', async (t) => {
  const { native, events, sessions, checkpoint, complete } = setup({ [enabledKey]: true }, {
    post(message) {
      if (message.type === 'checkpoint') throw new Error('Native channel closed.');
    },
  });
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  const [port] = await opening;
  sayHello(port);
  port.receive({ type: 'ready-confirmed', version: bridgeVersion });
  port.receive({ type: 'session-start', owner: 'owner' });
  const step = { name: 'browser_list_tabs', arguments: {} };
  port.receive({ type: 'call', owner: 'owner', id: 'call', name: 'browser_batch', args: { steps: [step] } });
  const aborting = once(events, 'abort');
  checkpoint([{ name: step.name, result: { tabs: [] } }]);
  await aborting;
  assert.equal(port.disconnected, true);
  assert.equal(sessions.size, 0);
  assert.equal(native.status, 'Reconnecting…');
  complete({ complete: true, entries: [] });
  await Promise.resolve();
  assert.equal(port.messages.length, 1);
});

test('default companion construction is disconnected before restoring preferences', () => {
  const native = createNativeCompanion({ storage: { local: {} }, capabilities: { nativeHostName: 'fixture' } });
  assert.equal(native.enabled, false, 'start with the connection disabled');
  assert.equal(native.status, 'Disconnected', 'report the initial status before IO');
});

test('a checkpoint write superseded by immediate disconnect cannot restart the old connection', async (t) => {
  let port;
  const { native, events, checkpoint, complete, sessions } = setup({ [enabledKey]: true }, {
    post(message) {
      if (message.type !== 'checkpoint') return;
      port.receive({ type: 'hello', version: bridgeVersion + 1 });
      throw new Error('The old channel closed while posting.');
    },
  });
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  [port] = await opening;
  sayHello(port, false);
  const owner = 'owner';
  port.receive({ type: 'session-start', owner });
  port.receive({ type: 'call', owner, id: 'call', name: 'browser_list_tabs', args: {} });
  checkpoint([]);
  complete({ tabs: [] });
  await Promise.resolve();
  assert.equal(native.status, 'Companion version mismatch', 'keep the reason that closed the channel');
  assert.equal(sessions.size, 0, 'clear the sessions of the superseded channel');
  assert.deepEqual(port.messages, [{ type: 'ready', version: bridgeVersion }], 'post no result to the stale channel');
});

test('startup tolerates a storage read error and protects against a late profile read after disconnect', async (t) => {
  const event = new EventEmitter();
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const { native, ports } = setup({}, { get: async (key) => {
    if (key === enabledKey) throw new Error('Cannot read settings.');
    event.emit('read');
    return waiting;
  } });
  t.after(() => native.setEnabled(false));
  await native.restore();
  assert.equal(native.status, 'Cannot read settings.');
  const reading = once(event, 'read');
  await native.setEnabled(true);
  await reading;
  await native.setEnabled(false);
  release({ [profileKey]: 'home' });
  await new Promise(setImmediate);
  assert.equal(native.status, 'Disconnected');
  assert.equal(ports.length, 0);
});

test('a host launch error is recoverable without changing the configured profile', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const { native, events } = setup({ [profileKey]: 'work' }, { open: () => {
    if (++attempts === 1) throw new Error('Cannot open native host.');
  } });
  t.after(() => native.setEnabled(false));
  await native.setEnabled(true);
  await new Promise(setImmediate);
  assert.equal(native.status, 'Reconnecting…');

  const opening = once(events, 'port');
  t.mock.timers.tick(500);
  const [port] = await opening;
  sayHello(port);
  port.receive({ type: 'ready-confirmed', version: bridgeVersion });
  assert.equal(native.status, 'Connected');
  assert.equal(port.name, 'com.ainsep.browser.work');
});

test('a stalled companion preference read releases startup and permits a fresh connection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { native, events, settings } = setup({}, { get: async (key) => {
    if (key === enabledKey) return new Promise(() => {});
    return { [profileKey]: 'work' };
  } });
  t.after(() => native.setEnabled(false));
  const restoring = native.restore();
  t.mock.timers.tick(3000);
  await restoring;
  assert.equal(native.status, 'Companion settings storage did not respond.');
  assert.equal(native.enabled, false);

  const opening = once(events, 'port');
  await native.setEnabled(true);
  const [port] = await opening;
  sayHello(port, false);
  assert.equal(native.status, 'Connected');
  assert.equal(settings[enabledKey], true);
});


test('failure writing to the current native port reconnects and stale writes cannot delay the next attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let writeFailures = 0;
  const { native, ports, events } = setup({}, { post: (message) => {
    if (message.type === 'ready' && writeFailures++ < 2) throw new Error('The native port closed before the reply.');
  } });
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.setEnabled(true);
  const [first] = await opening;
  const hello = { type: 'hello', version: bridgeVersion, confirmsReady: false };
  first.receive(hello);
  await new Promise(setImmediate);
  assert.equal(first.disconnected, true);
  assert.equal(native.status, 'Reconnecting…');
  assert.deepEqual(first.messages, []);

  t.mock.timers.tick(500);
  await new Promise(setImmediate);
  assert.equal(ports.length, 2);
  const second = ports[1];
  second.receive(hello);
  second.disconnect();
  await new Promise(setImmediate);
  assert.equal(native.status, 'Reconnecting…');
  assert.deepEqual(second.messages, []);

  t.mock.timers.tick(1500);
  await new Promise(setImmediate);
  assert.equal(ports.length, 3, 'the stale response error did not advance the retry schedule');
  sayHello(ports[2], false);
  assert.equal(native.status, 'Connected');
});

test('a failed profile read after an explicit disconnect cannot schedule a reconnect', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const event = new EventEmitter();
  const pending = Promise.withResolvers();
  const { native, ports, changes, settings } = setup({}, { get: async (key) => {
    if (key === enabledKey) return {};
    event.emit('profile');
    return pending.promise;
  } });
  t.after(() => native.setEnabled(false));
  const reading = once(event, 'profile');
  await native.setEnabled(true);
  await reading;
  await native.setEnabled(false);
  pending.reject(new Error('Profile storage is unavailable.'));
  await new Promise(setImmediate);
  t.mock.timers.tick(30_000);
  await new Promise(setImmediate);
  assert.equal(native.status, 'Disconnected');
  assert.equal(settings[enabledKey], false);
  assert.deepEqual(changes, ['Connecting…', 'Disconnected']);
  assert.equal(ports.length, 0);
});

test('an upload assembly failure leaves other companion calls connected', async (t) => {
  const { native, events, sessions, calls } = setup();
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.setEnabled(true);
  const [port] = await opening;
  sayHello(port, false);
  port.receive({ type: 'session-start', owner: 'other' });
  const owner = 'uploading';
  const id = 'oversized-upload';
  const part = 'dGVzdA==';
  port.receive({ type: 'session-start', owner });
  port.receive({ type: 'upload-file', owner, id, index: 0, name: 'fixture.txt', mimeType: 'text/plain' });
  port.receive({ type: 'upload-chunk', owner, id, index: 0, data: part });
  const args = { tabId: 7, ref: '00000000-0000-4000-8000-000000000000:1', paths: ['/files/fixture.txt'] };
  const join = Array.prototype.join;
  try {
    Array.prototype.join = function (separator) {
      if (this.length === 1 && this[0] === part) throw new RangeError('Invalid string length');
      return join.call(this, separator);
    };
    port.receive({ type: 'call', owner, id, name: 'browser_upload', args });
  } finally {
    Array.prototype.join = join;
  }
  assert.deepEqual(port.messages.at(-1), { type: 'result', id, error: 'Invalid string length' });
  assert.equal(native.status, 'Connected');
  assert.equal(sessions.size, 2);
  port.receive({ type: 'call', owner: 'other', id: 'next', name: 'browser_list_tabs', args: {} });
  assert.equal(calls.at(-1).owner, 'agent:other');
});
