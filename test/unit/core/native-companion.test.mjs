import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { createNativeCompanion } from '../../../src/core/native-companion.js';
import { createNativeSessions } from '../../../src/core/native-sessions.js';
import { stopAgent, stopAgents } from '../../../src/core/agent-stop.js';
import { saveCompanionProfile } from '../../../src/core/native-profile.js';
import { setup } from '../../fixtures/native-companion.mjs';
import { bridgeVersion } from '../../../src/protocol/tools.js';
import { BrowserToolError, toolFailures } from '../../../src/protocol/errors.js';

const enabledKey = 'ainsep-companion-enabled';
const profileKey = 'ainsep-companion-profile';
const retryAlarm = 'ainsep-companion-retry';
const installAlarm = 'ainsep-companion-install-retry';

function sayHello(port, confirmsReady = true) {
  port.receive({ type: 'hello', version: bridgeVersion, confirmsReady });
  assert.deepEqual(port.messages[0], { type: 'ready', version: bridgeVersion });
}

test('the native bridge preserves the message and metadata for a typed controller failure', async (t) => {
  const { native, events, complete } = setup();
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  const [port] = await opening;
  sayHello(port, false);
  port.receive({ type: 'session-start', owner: 'agent' });
  port.receive({ type: 'call', owner: 'agent', id: 'read', name: 'browser_snapshot', args: { tabId: 7 } });
  const message = 'This tab is not shared with your session.';
  complete(Promise.reject(new BrowserToolError(message, toolFailures.noAccess)));
  await new Promise(setImmediate);
  assert.deepEqual(port.messages.at(-1), {
    type: 'result', id: 'read', error: message, errorDetails: { code: 'NO_ACCESS', retryable: false },
  });
});

test('a fresh profile connects automatically and waits for the handshake, releases old sessions, and reconnects', { timeout: 3500 }, async (t) => {
  const { native, settings, events, sessions, changes, calls, complete, checkpoint, alarms } = setup();
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  const [first] = await opening;
  assert.equal(settings[enabledKey], undefined, 'the default does not write an explicit preference');
  assert.equal(native.enabled, true);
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
  assert.equal(native.status, 'Disconnected');
  assert.equal(sessions.size, 0);
  assert.equal(alarms.get(retryAlarm).delayInMinutes, 0.5);
  await native.onAlarm(alarms.get(retryAlarm));
  const [second] = await reconnecting;
  sayHello(second);
  second.receive({ type: 'ready-confirmed', version: bridgeVersion });
  assert.equal(native.status, 'Connected');
  complete({ tabs: [] });
  await Promise.resolve();
  assert.equal(first.messages.length, 1, 'no result is sent down the defunct port');
  assert.equal(second.messages.length, 1, 'no prior call is replayed on the new connection');
  assert.deepEqual(changes.slice(-3), ['Disconnected', 'Connecting…', 'Connected']);
  first.receive({ type: 'session-start', owner: 'stale' });
  assert.equal(sessions.size, 0);

  second.receive({ type: 'ignored' });
  second.receive({ type: 'session-start', owner: 'new' });
  second.receive({ type: 'call', owner: 'new', id: 'read', name: 'browser_list_tabs' });
  second.receive({type:'session-start',owner:'other'});
  second.receive({type:'cancel',owner:'other',id:'read'});
  second.receive({type:'session-end',owner:'other'});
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

test('a new background restores an opted-in named profile and supports a one-step handshake', async (t) => {
  const { native, events, settings, ports } = setup({ [enabledKey]: true, [profileKey]: 'work' });
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await Promise.all([native.restore(), native.restore()]);
  const [port] = await opening;
  assert.equal(port.name, 'com.ainsep.browser.work');
  sayHello(port, false);
  assert.equal(native.status, 'Connected');
  assert.equal(ports.length, 1);
  await Promise.all([native.setEnabled(false), native.setProfile('home')]);
  assert.equal(settings[profileKey], 'home');
  assert.equal(settings[enabledKey], false);
});

test('Firefox caps recurring backoff and never accepts an invalid protocol version', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { native, events, ports, alarms } = setup({}, { platform: 'firefox', rejectSession: true });
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  const [first] = await opening;
  assert.equal(first.name, 'com.ainsep.firefox');
  first.receive({ type: 'session-start', owner: 'too-early' });
  sayHello(first);
  first.receive({ type: 'ready-confirmed', version: bridgeVersion });
  first.receive({ type: 'session-start', owner: 'refused' });
  assert.equal(first.messages.at(-1).type, 'session-rejected');

  first.error = { message: 'The Firefox host closed.' };
  first.disconnect();
  for (const wait of [0.5, 1, 2, 2]) {
    const alarm = alarms.get(retryAlarm);
    assert.equal(alarm.delayInMinutes, wait);
    assert.equal(alarm.periodInMinutes, wait);
    await native.onAlarm(alarm);
    const port = ports.at(-1);
    if (wait === 0.5) t.mock.timers.tick(10_000);
    else port.disconnect();
  }
  assert.equal(ports.length, 5);
  assert.equal(native.status, 'Disconnected');
  await native.onAlarm(alarms.get(retryAlarm));
  const mismatch = ports.at(-1);
  mismatch.receive({ type: 'hello', version: bridgeVersion - 1 });
  assert.deepEqual(mismatch.messages, [{ type: 'ready', version: bridgeVersion }], 'the companion learns this version');
  assert.equal(native.status, 'Companion version mismatch');
  assert.equal(alarms.get('ainsep-companion-older-retry').delayInMinutes, 2, 'an updated host can connect on a later retry');
});

test('the handshake reports a newer companion and clears that direction on retry', async (t) => {
  const { native, events, ports, alarms } = setup();
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  const [first] = await opening;
  first.receive({ type: 'hello', version: bridgeVersion + 1 });
  assert.equal(native.status, 'Companion version mismatch');
  assert.equal(native.newerCompanion, true);
  assert.deepEqual(first.messages, [{ type: 'ready', version: bridgeVersion }]);
  await native.onAlarm(alarms.get('ainsep-companion-newer-retry'));
  assert.equal(native.newerCompanion, false);
  ports.at(-1).receive({ type: 'hello', version: bridgeVersion - 1 });
  assert.equal(native.status, 'Companion version mismatch');
  assert.equal(native.newerCompanion, false);
});

test('a background wake restores the version mismatch in both directions', async () => {
  for (const offset of [-1, 1]) {
    const { native, events, alarms } = setup();
    const opening = once(events, 'port');
    await native.restore();
    const [first] = await opening;
    first.receive({ type: 'hello', version: bridgeVersion + offset });
    assert.equal(first.disconnected, true);

    const { native: resumed, ports } = setup({}, { alarms });
    await resumed.restore();
    assert.equal(resumed.status, 'Companion version mismatch');
    assert.equal(resumed.newerCompanion, offset > 0);
    assert.deepEqual(ports, []);
    await resumed.onAlarm([...alarms.values()][0]);
    sayHello(ports[0], false);
    assert.equal(resumed.status, 'Connected');
    assert.equal(resumed.newerCompanion, false);
    assert.equal(alarms.size, 0);
    await resumed.setEnabled(false);
  }
});

test('a missing host retries after a background wake and resumes as soon as the alarm finds it', async (t) => {
  const { native, ports, alarms } = setup();
  const { native: resumed, ports: resumedPorts } = setup({}, { platform: 'firefox', alarms });
  t.after(() => resumed.setEnabled(false));
  await native.restore();
  await new Promise(setImmediate);
  ports[0].error = { message: 'Specified native messaging host not found.' };
  ports[0].disconnect();
  assert.equal(native.status, 'Companion not installed');
  assert.equal(alarms.get(installAlarm).periodInMinutes, 0.5);

  await resumed.restore();
  assert.equal(resumed.status, 'Companion not installed');
  assert.deepEqual(resumedPorts, [], 'an unrelated wake honors the existing backoff countdown');
  assert.equal(resumed.onAlarm({ name: 'workflow' }), false);
  await resumed.onAlarm({ name: retryAlarm });
  assert.deepEqual(resumedPorts, [], 'ignore a stale retry for a different status');
  await resumed.onAlarm(alarms.get(installAlarm));
  resumedPorts[0].error = { message: 'No such native application com.ainsep.firefox' };
  resumedPorts[0].disconnect();
  assert.equal(resumed.status, 'Companion not installed');
  assert.equal(alarms.get(installAlarm).periodInMinutes, 1);
  await resumed.onAlarm(alarms.get(installAlarm));
  sayHello(resumedPorts[1], false);
  assert.equal(resumed.status, 'Connected');
  assert.equal(alarms.size, 0, 'cancel the recurring alarm once handshaken');
});

test('an explicit opt-out survives a wake, a retry and startup until re-enabled', async (t) => {
  const { native, ports, settings, alarms } = setup();
  await native.restore();
  await new Promise(setImmediate);
  ports[0].disconnect();
  const queued = alarms.get(retryAlarm);
  await native.setEnabled(false);
  assert.equal(alarms.size, 0);
  const { native: resumed, ports: resumedPorts, events } = setup(settings, { alarms });
  t.after(() => resumed.setEnabled(false));
  alarms.set(retryAlarm, queued);
  await resumed.onAlarm(queued);
  await resumed.start();
  assert.equal(resumed.status, 'Disconnected');
  assert.equal(alarms.size, 0, 'discard even an alarm left over from before the opt-out');
  assert.deepEqual(resumedPorts, []);
  const opening = once(events, 'port');
  await resumed.setEnabled(true);
  sayHello((await opening)[0], false);
  assert.equal(resumed.status, 'Connected');
});

test('startup checks immediately when a retry alarm survived browser shutdown', async (t) => {
  const alarms = new Map([[retryAlarm, { name: retryAlarm, periodInMinutes: 1 }]]);
  const { native, ports } = setup({}, { alarms });
  t.after(() => native.setEnabled(false));
  await Promise.all([native.start(), native.start()]);
  assert.equal(native.status, 'Connecting…');
  assert.equal(ports.length, 1, 'startup and installation notifications cannot launch duplicate hosts');
  sayHello(ports[0], false);
  assert.equal(alarms.size, 0);
});

test('alarm failures are reported and do not stop a fresh startup from reaching the host', async (t) => {
  const reject = async () => { throw new Error('Alarm API failed.'); };
  const log = t.mock.method(console, 'error', () => {});
  const { native, ports } = setup({}, { alarmApi: { get: reject, create: reject, clear: reject } });
  t.after(() => native.setEnabled(false));
  await native.start();
  await new Promise(setImmediate);
  assert.deepEqual(ports.map(({ name }) => name), ['com.ainsep.browser']);
  sayHello(ports[0], false);
  assert.equal(native.status, 'Connected', 'alarm errors do not block the host handshake');
  ports[0].disconnect();
  await native.setEnabled(false);
  await new Promise(setImmediate);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), Array.from(
    { length: 3 }, () => ['The browser could not manage the companion retry alarm.'],
  ));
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
  assert.equal(native.status, 'Disconnected');
  complete({ complete: true, entries: [] });
  await Promise.resolve();
  assert.equal(port.messages.length, 1);
});

test('default companion construction is disconnected before restoring preferences', () => {
  const native = createNativeCompanion({ storage: { local: {} }, capabilities: { nativeHostName: 'fixture' } });
  assert.equal(native.enabled, false, 'start with the connection disabled');
  assert.equal(native.status, 'Connecting…', 'report the initial status before IO');
});

test('a checkpoint write superseded by immediate disconnect cannot restart the old connection', async (t) => {
  let port;
  const { native, events, checkpoint, complete, sessions } = setup({ [enabledKey]: true }, {
    post(message) {
      if (message.type !== 'checkpoint') return;
      port.receive({ type: 'hello', version: bridgeVersion - 1 });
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
  // The second announcement answers the mismatched greeting; no result follows it.
  const announced = { type: 'ready', version: bridgeVersion };
  assert.deepEqual(port.messages, [announced, announced], 'post no result to the stale channel');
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
  const { native, events, alarms } = setup({ [profileKey]: 'work' }, { open: () => {
    if (++attempts === 1) throw new Error('Cannot open native host.');
  } });
  t.after(() => native.setEnabled(false));
  await native.setEnabled(true);
  await new Promise(setImmediate);
  assert.equal(native.status, 'Disconnected');

  const opening = once(events, 'port');
  await native.onAlarm(alarms.get(retryAlarm));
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
  const { native, ports, events, alarms } = setup({}, { post: (message) => {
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
  assert.equal(native.status, 'Disconnected');
  assert.deepEqual(first.messages, []);

  await native.onAlarm(alarms.get(retryAlarm));
  await new Promise(setImmediate);
  assert.equal(ports.length, 2);
  const second = ports[1];
  second.receive(hello);
  second.disconnect();
  await new Promise(setImmediate);
  assert.equal(native.status, 'Disconnected');
  assert.deepEqual(second.messages, []);

  assert.equal(alarms.get(retryAlarm).periodInMinutes, 1);
  await native.onAlarm(alarms.get(retryAlarm));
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
  assert.deepEqual(changes, ['Disconnected']);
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

test('stopping one MCP client cancels its in-flight call without affecting another', async (t) => {
  const { native, events, sessions, ended, calls, complete } = setup();
  t.after(() => native.setEnabled(false));
  native.stopClient('agent:offline');
  const opening = once(events, 'port');
  await native.restore();
  const [port] = await opening;
  sayHello(port, false);
  for (const owner of ['first', 'second']) port.receive({ type: 'session-start', owner });
  const call = { type: 'call', owner: 'first', id: 'active', name: 'browser_list_tabs' };
  port.receive({ ...call, owner: 'second', id: 'other' });
  port.receive(call);
  const aborted = once(events, 'abort');
  native.stopClient('agent:first');
  await aborted;
  assert.deepEqual(port.messages.at(-1), { type: 'session-stop', owner: 'first' });
  native.stopClient('agent:first');
  port.receive({ type: 'session-end', owner: 'first' });
  port.receive({ ...call, id: 'late' });
  assert.equal(calls.length, 2, 'ignore stale requests');
  assert.equal(sessions.has('agent:first'), false);
  assert.equal(sessions.has('agent:second'), true);
  complete({ tabs: [] });
  await Promise.resolve();
  assert.deepEqual(port.messages.at(-1), { type: 'session-stop', owner: 'first' }, 'no late tool reply reaches the closed session');
  port.receive({ type: 'session-end', owner: 'second' });
  assert.deepEqual(ended, [{ owner: 'agent:first', stopped: true }, { owner: 'agent:second', stopped: false }], 'only a stopped session ends for good');
});

test('a failed session stop write clears a broken connection', async (t) => {
  const { native, events, sessions } = setup({}, { post(message) {
    if (message.type === 'session-stop') throw new Error('Native channel closed');
  } });
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  const [port] = await opening;
  sayHello(port, false);
  port.receive({ type: 'session-start', owner: 'first' });
  native.stopClient('agent:first');
  assert.equal(native.status, 'Disconnected');
  assert.equal(sessions.size, 0);
});

test('Disconnect keeps the live connection and allows a retry when saving the preference fails', async () => {
  const key = 'ainsep-companion-enabled';
  let fail = true;
  const { native, ports, settings, events } = setup({ [key]: true }, {
    async set() {
      if (fail) throw new Error('Preference storage unavailable');
    },
  });
  const opened = once(events, 'port');
  await native.restore();
  await opened;
  sayHello(ports[0], false);
  assert.equal(native.status, 'Connected');
  await assert.rejects(native.setEnabled(false), /Preference storage unavailable/);
  assert.equal(native.status, 'Connected');
  assert.equal(native.enabled, true);
  assert.equal(ports[0].disconnected, false);
  assert.equal(settings[key], true);
  fail = false;
  await native.setEnabled(false);
  assert.equal(settings[key], false);
  assert.equal(native.status, 'Disconnected');
  assert.equal(ports[0].disconnected, true);
});

test('restore retries the saved preference after an unavailable storage read',async()=>{
  let attempts = 0;
  const {native} = setup({},{get:async () => {
    if (!attempts++) throw new Error('not ready');
    return {[enabledKey]:false};
  }});
  await native.restore();
  assert.equal(native.status,'not ready');
  await native.restore();
  assert.equal(attempts,2);
  assert.equal(native.enabled,false);
});

async function openFixture(bridge) {
  const opened = once(bridge.events, 'port');
  await bridge.native.restore();
  const [port] = await opened;
  sayHello(port, false);
  return port;
}

// A rollback passes through several storage and connection turns.
async function settle() {
  for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
}

const list = { type: 'call', name: 'browser_list_tabs', owner: 'first', id: 'request' };
const forwarded = { type: 'result-forwarded', id: list.id, owner: list.owner };

test('self-stop retires the operation immediately and closes the session after the final result is forwarded', async (t) => {
  const ended = [];
  const pending = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  let pendingSignal;
  const bridge = setup({}, { controller: {
    connect() {},
    disconnect: (owner, options) => ended.push({ owner, ...options }),
    call(owner, _name, { signal, afterReply }) {
      if (!pendingSignal) {
        pendingSignal = signal;
        return pending.promise;
      }
      assert.deepEqual(stopAgent(bridge, owner, { caller: owner, afterReply }), { accepted: true });
      return receipt.promise;
    },
  } });
  t.after(() => bridge.native.setEnabled(false));
  const port = await openFixture(bridge);
  port.receive({ type: 'session-start', owner: list.owner });
  port.receive({ ...list, id: 'pending' });
  port.receive(list);
  assert.equal(pendingSignal.aborted, true);
  assert.deepEqual(ended, [{ owner: 'agent:first', stopped: true }]);
  assert.equal(bridge.native.stopClient('agent:first'), false);
  port.receive(forwarded);
  assert.equal(port.messages.length, 1, 'an acknowledgement before the result does not close the session');
  receipt.resolve({ accepted: true });
  pending.resolve({ tabs: [] });
  await new Promise(setImmediate);
  assert.deepEqual(port.messages.slice(1), [
    { type: 'result', id: list.id, owner: list.owner, transition: true, result: { accepted: true } },
  ]);
  port.receive({ ...forwarded, owner: 'other' });
  port.receive({ ...forwarded, id: 'other' });
  assert.equal(port.messages.length, 2);
  port.receive(forwarded);
  port.receive(forwarded);
  assert.deepEqual(port.messages.slice(2), [{ type: 'session-stop', owner: list.owner }]);
});

test('a missing forwarding confirmation finishes an accepted stop even if its controller never replies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const bridge = setup({}, { controller: {
    connect() {},
    disconnect() {},
    call(owner, _name, options) {
      signal = options.signal;
      assert.equal(bridge.native.stopClient(owner, options.afterReply), true);
      return new Promise(() => {});
    },
  } });
  t.after(() => bridge.native.setEnabled(false));
  const port = await openFixture(bridge);
  port.receive({ type: 'session-start', owner: list.owner });
  port.receive(list);
  t.mock.timers.tick(999);
  assert.equal(port.messages.length, 1);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.deepEqual(port.messages.slice(1), [{ type: 'session-stop', owner: list.owner }]);
});

test('a stale session transition cannot send a stop on the replacement channel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bridge = setup({}, { controller: {
    connect() {},
    disconnect() {},
    call(owner, _name, { afterReply }) {
      assert.equal(bridge.native.stopClient(owner, afterReply), true);
      return { accepted: true };
    },
  } });
  t.after(() => bridge.native.setEnabled(false));
  const first = await openFixture(bridge);
  first.receive({ type: 'session-start', owner: list.owner });
  first.receive(list);
  await new Promise(setImmediate);
  first.disconnect();
  await bridge.native.onAlarm(bridge.alarms.get(retryAlarm));
  const second = bridge.ports.at(-1);
  sayHello(second, false);
  first.receive(forwarded);
  second.receive(forwarded);
  t.mock.timers.tick(1000);
  assert.deepEqual(second.messages, [{ type: 'ready', version: bridgeVersion }]);
  assert.equal(bridge.native.status, 'Connected');
});

test('profile saves are serialized until the connection transition and reuse automatic connection', async (t) => {
  const writes = [];
  const bridge = setup({}, { set: (values) => { writes.push(values); } });
  t.after(() => bridge.native.setEnabled(false));
  const first = await openFixture(bridge);
  first.receive({ type: 'session-start', owner: list.owner });
  let finish;
  const change = bridge.native.setProfile('research', (effect) => { finish = effect; });
  const reset = bridge.native.setProfile('');
  assert.deepEqual(await change, {
    previousProfile: '', profile: 'research', saved: true, reconnecting: true, connectionWillClose: true,
  });
  await new Promise(setImmediate);
  assert.deepEqual(writes, [{ [profileKey]: 'research' }]);
  assert.equal(first.disconnected, false);
  finish();
  assert.equal(first.disconnected, true);
  assert.deepEqual(bridge.ended, [{ owner: 'agent:first', stopped: true }]);
  assert.deepEqual(await reset, {
    previousProfile: 'research', profile: '', saved: true, reconnecting: true, connectionWillClose: true,
  });
  assert.equal(bridge.settings[enabledKey], undefined);
  await new Promise(setImmediate);
  assert.equal(bridge.ports.at(-1).name, 'com.ainsep.browser');
  assert.deepEqual(await saveCompanionProfile(bridge, ''), {
    previousProfile: '', profile: '', saved: true, reconnecting: false, connectionWillClose: false,
  });
  assert.deepEqual(writes, [{ [profileKey]: 'research' }, { [profileKey]: '' }]);
  await assert.rejects(bridge.native.setProfile('default'), /reserved/);
});

test('a failed profile save leaves the current host connected', async (t) => {
  const bridge = setup({}, { set(values) {
    if (Object.hasOwn(values, profileKey)) throw new Error('Profile storage failed');
  } });
  t.after(() => bridge.native.setEnabled(false));
  const first = await openFixture(bridge);
  await assert.rejects(bridge.native.setProfile('research'), /Profile storage failed/);
  assert.equal(first.disconnected, false);
  assert.equal(bridge.settings[profileKey], undefined);
});

test('a profile whose host is missing after an unacknowledged channel loss gives way to the previous one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let missing = false;
  const bridge = setup({}, {
    open() { if (missing) throw new Error('Host unavailable'); },
    controller: {
      connect() {},
      disconnect() {},
      call(_owner, _name, { afterReply }) {
        return bridge.native.setProfile('research', afterReply);
      },
    },
  });
  t.after(() => bridge.native.setEnabled(false));
  const first = await openFixture(bridge);
  first.receive({ type: 'session-start', owner: list.owner });
  first.receive(list);
  await new Promise(setImmediate);
  assert.equal(first.messages.at(-1).transition, true);
  missing = true;
  first.disconnect();
  first.receive(forwarded);
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  await settle();
  assert.equal(bridge.settings[profileKey], '');
  assert.equal(bridge.native.status, 'Disconnected');
  assert.equal(bridge.native.profileFailure, 'research');
  missing = false;
  await bridge.native.onAlarm(bridge.alarms.get(retryAlarm));
  const second = bridge.ports.at(-1);
  assert.equal(second.name, 'com.ainsep.browser');
  sayHello(second, false);
  assert.equal(bridge.native.status, 'Connected');
});

test('a pending transition owns its call ID until it can be acknowledged', async (t) => {
  let count = 0;
  let effects = 0;
  const bridge = setup({}, { controller: {
    connect() {},
    disconnect() {},
    call(_owner, _name, { afterReply }) {
      count++;
      afterReply(() => { effects++; });
      assert.throws(() => afterReply(() => {}), /already pending/);
      return { accepted: true };
    },
  } });
  t.after(() => bridge.native.setEnabled(false));
  const port = await openFixture(bridge);
  port.receive({ type: 'session-start', owner: list.owner });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  port.receive(list);
  port.receive(list);
  await new Promise(setImmediate);
  port.receive(list);
  assert.equal(count, 1);
  port.receive(forwarded);
  t.mock.timers.tick(1000);
  assert.equal(effects, 1);
});

test('global Stop defers only its calling MCP session', async (t) => {
  const agents = new Set();
  const controller = {
    connect: (owner) => agents.add(owner),
    disconnect: (owner) => agents.delete(owner),
    stateFor: () => ({ agents: [...agents].map((id) => ({ id })) }),
    stop() {},
    call(caller, _name, { afterReply }) {
      return stopAgents({ native: bridge.native, controller, workflows }, { caller, afterReply });
    },
  };
  const workflows = { pause: t.mock.fn() };
  const bridge = setup({}, { controller });
  t.after(() => bridge.native.setEnabled(false));
  const port = await openFixture(bridge);
  for (const owner of [list.owner, 'idle']) port.receive({ type: 'session-start', owner });
  port.receive(list);
  await new Promise(setImmediate);
  assert.deepEqual(port.messages.slice(1), [
    { type: 'session-stop', owner: 'idle' },
    {
      type: 'result', id: list.id, owner: list.owner, transition: true,
      result: { tasks: 0, agents: 2, workflows: 0, recordings: 0 },
    },
  ]);
  port.receive(forwarded);
  assert.deepEqual(port.messages.at(-1), { type: 'session-stop', owner: list.owner });
  assert.equal(workflows.pause.mock.callCount(), 1);
  assert.deepEqual(stopAgent(bridge, 'agent:idle'), { accepted: false });
  assert.deepEqual(await stopAgents({ native: bridge.native, controller, workflows }), {
    tasks: 0, agents: 0, workflows: 0, recordings: 0,
  });
});

test('native sessions accept a trimmed client label and use a generic label for a blank one', (t) => {
  const controller = { connect: t.mock.fn(), disconnect: t.mock.fn() };
  const channel = { post: t.mock.fn() };
  const sessions = createNativeSessions({
    controller,
    isCurrent: (candidate) => candidate === channel,
    lost: () => assert.fail('The channel is live'),
  });
  sessions.receive(channel, { type: 'session-start', owner: 'first', label: ' Research client ' });
  sessions.receive(channel, { type: 'session-start', owner: 'second', label: ' ' });
  assert.deepEqual(controller.connect.mock.calls.map((call) => call.arguments), [
    ['agent:first', 'Research client'], ['agent:second', 'MCP session 2'],
  ]);
  assert.equal(channel.post.mock.callCount(), 0);
  sessions.clear(false);
  assert.equal(controller.disconnect.mock.callCount(), 2);
});

test('a profile that never completes a handshake gives way to the one that worked', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let refusals = 0;
  const bridge = setup({}, {
    open() { if (refusals-- > 0) throw new Error('Host unavailable'); },
  });
  t.after(() => bridge.native.setEnabled(false));
  await openFixture(bridge);
  const failures = [
    ['refused', () => {}],
    ['closed', () => bridge.ports.at(-1).disconnect()],
    ['silent', () => t.mock.timers.tick(10_000)],
    ['outdated', () => bridge.ports.at(-1).receive({ type: 'hello', version: bridgeVersion + 1 })],
  ];
  for (const [alias, fail] of failures) {
    refusals = alias === 'refused' ? 1 : 0;
    await bridge.native.setProfile(alias);
    await settle();
    fail();
    await settle();
    assert.equal(await bridge.native.profile(), '', alias);
    assert.equal(bridge.native.profileFailure, alias);
    assert.equal(bridge.ports.at(-1).name, 'com.ainsep.browser');
    sayHello(bridge.ports.at(-1), false);
    assert.equal(bridge.native.status, 'Connected');
    assert.equal(bridge.native.profileFailure, alias, 'the failure stays visible after the old profile returns');
  }
  await bridge.native.setEnabled(false);
  await bridge.native.setEnabled(true);
  assert.equal(bridge.native.profileFailure, undefined, 'connecting again clears the failure');
});

test('a profile that worked stays, and so does a first profile whose companion is not installed yet', async (t) => {
  const fresh = setup();
  t.after(() => fresh.native.setEnabled(false));
  const opening = once(fresh.events, 'port');
  await fresh.native.restore();
  await opening;
  await fresh.native.setProfile('work');
  await settle();
  fresh.ports.at(-1).disconnect();
  await settle();
  assert.equal(await fresh.native.profile(), 'work');
  assert.equal(fresh.native.profileFailure, undefined);

  const bridge = setup();
  t.after(() => bridge.native.setEnabled(false));
  await openFixture(bridge);
  await bridge.native.setProfile('research');
  await settle();
  sayHello(bridge.ports.at(-1), false);
  bridge.ports.at(-1).disconnect();
  await settle();
  assert.equal(await bridge.native.profile(), 'research');
  assert.equal(bridge.native.profileFailure, undefined);
});

test('disconnecting cancels a rollback and a rollback that cannot be saved stays disconnected', async (t) => {
  let gate;
  let refuseWrites = false;
  const bridge = setup({}, {
    async set(values) {
      if (!Object.hasOwn(values, profileKey)) return;
      if (refuseWrites) throw new Error('Storage failed');
      await gate?.promise;
    },
  });
  t.after(() => bridge.native.setEnabled(false));
  await openFixture(bridge);
  await bridge.native.setProfile('first');
  await settle();
  gate = Promise.withResolvers();
  bridge.ports.at(-1).disconnect();
  await settle();
  await bridge.native.setEnabled(false);
  gate.resolve();
  await settle();
  assert.equal(bridge.native.status, 'Disconnected');
  assert.equal(bridge.native.profileFailure, undefined);

  gate = undefined;
  await bridge.native.setProfile('');
  await bridge.native.setEnabled(true);
  await settle();
  sayHello(bridge.ports.at(-1), false);
  await bridge.native.setProfile('second');
  await settle();
  refuseWrites = true;
  bridge.ports.at(-1).disconnect();
  await settle();
  assert.equal(bridge.native.status, 'Disconnected');
  assert.equal(bridge.native.profileFailure, undefined);
});

test('key storage follows the companion that announced it', async (t) => {
  const { native, events } = setup();
  t.after(() => native.setEnabled(false));
  const opening = once(events, 'port');
  await native.restore();
  const [port] = await opening;
  port.receive({ type: 'hello', version: bridgeVersion, confirmsReady: true, keychain: true });
  assert.equal(native.secrets.available(), false, 'not before the handshake finishes');
  port.receive({ type: 'ready-confirmed', version: bridgeVersion });
  assert.equal(native.secrets.available(), true);
  const read = native.secrets.request('get', 'entry-1');
  const { id } = port.messages.at(-1);
  port.receive({ type: 'secret-result', id, ok: true, value: 'sample-secret' });
  assert.equal(await read, 'sample-secret');
  const cut = native.secrets.request('get', 'entry-1');
  port.disconnect();
  await assert.rejects(cut, /cannot store keys/);
  assert.equal(native.secrets.available(), false);
});
