import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { bindAgentRecording } from '../../../../src/chrome/visual/agent-recording.js';

const owner = 'agent:owner';
const id = 'recording';
const file = { path: '/tmp/clip.gif' };

function fixture(t) {
  const frame = t.mock.fn(async () => ({ data: 'fixture' }));
  const encode = {
    start: t.mock.fn(async () => {}),
    add: t.mock.fn(async () => {}),
    finish: t.mock.fn(async () => file),
    recover: t.mock.fn(async () => file),
    export: t.mock.fn(async () => file),
    discard: t.mock.fn(async () => {}),
  };
  const timers = new Map();
  const stopOwned = t.mock.fn(async () => {});
  const start = t.mock.fn(async () => ({ id }));
  const focusTab = t.mock.fn(async () => ({ windowId: 1 }));
  const grant = new AbortController();
  const scope = t.mock.fn(async () => ({ check: async () => {}, grantSignal: grant.signal }));
  const recording = bindAgentRecording(
    { browser: { focusTab }, controller: { visualScope: scope }, start, frame, encode },
    {
      stopOwned,
      setTimer(run) {
        timers.set(run, run);
        return run;
      },
      clearTimer(timer) {
        timers.delete(timer);
      },
    },
  );
  const call = (action, input, { who = owner, signal, sessionKey } = {}) =>
    recording.call({ owner: who, signal, sessionKey, input: { action, tabId: 7, recordingId: id, ...input } });
  return { recording, call, frame, encode, timers, start, scope, focusTab, stopOwned, grant };
}

test('an agent can start, sample, stop, and export only its own recording', async (t) => {
  const { call, frame, encode, timers, start, stopOwned } = fixture(t);
  assert.deepEqual(await call('start', { clicks: true, format: 'gif' }), { recordingId: id, status: 'recording' });
  assert.equal(start.mock.calls[0].arguments[0].pointerOverlay, true);
  assert.equal(encode.add.mock.callCount(), 1);
  await assert.rejects(call('export', {}, { who: 'another' }), /belongs to this session/);

  frame.mock.mockImplementationOnce(async () => ({ skipped: true }));
  [...timers.values()][0]();
  await setImmediate();
  assert.equal(encode.add.mock.callCount(), 1);
  [...timers.values()][0]();
  await setImmediate();
  assert.equal(encode.add.mock.callCount(), 2);

  assert.deepEqual(await call('stop'), { recordingId: id, status: 'stopped' });
  assert.equal(stopOwned.mock.callCount(), 1);
  assert.equal(timers.size, 0);
  assert.deepEqual(await call('export'), file);
  assert.deepEqual(encode.export.mock.calls[0].arguments, [id, file, undefined]);
});

test('the restored agent can stop and export an orphaned offscreen recording', async (t) => {
  const { call, encode } = fixture(t);
  const sessionKey = 'restored-session-key';
  const before = fixture(t);
  await before.call('start', {}, { sessionKey });
  assert.equal(before.encode.start.mock.calls[0].arguments[1].sessionKey, sessionKey);
  await before.call('stop');
  const note = 'The browser background restarted. The recording contains the frames captured before it restarted.';
  assert.deepEqual(await call('stop', {}, { sessionKey }), { recordingId: id, status: 'stopped', note });
  assert.deepEqual(encode.recover.mock.calls[0].arguments, [id, sessionKey]);
  assert.deepEqual(await call('export'), file);
  await assert.rejects(call('export', {}, { who: 'another', sessionKey }), /belongs to this session/);
  assert.equal(encode.recover.mock.callCount(), 1);
});

test('concurrent recovery shares a recording and failed recovery can be retried', async (t) => {
  const { call, encode } = fixture(t);
  const options = { sessionKey: 'restored-session-key' };
  encode.recover.mock.mockImplementationOnce(async () => {
    throw new Error('encoder unavailable');
  });
  await assert.rejects(call('export', {}, options), /encoder unavailable/);
  const [stopped, exported] = await Promise.all([call('stop', {}, options), call('export', {}, options)]);
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(exported, file);
});

test('start checks cancellation, ownership, and cleans up an encoder that fails to start', async (t) => {
  const { call, encode, stopOwned, scope, focusTab } = fixture(t);
  await assert.rejects(call('start', {}, { signal: AbortSignal.abort(new Error('cancelled')) }), /cancelled/);
  assert.equal(focusTab.mock.callCount(), 0);
  scope.mock.mockImplementationOnce(async () => {
    throw new Error('Not shared');
  });
  await assert.rejects(call('start'), /Not shared/);
  encode.start.mock.mockImplementationOnce(async () => {
    throw new Error('encoder fault');
  });
  encode.discard.mock.mockImplementationOnce(async () => {
    throw new Error('discard fault');
  });
  await assert.rejects(call('start', { pointer: true }), /encoder fault/);
  assert.equal(stopOwned.mock.callCount(), 1);
  assert.equal(encode.discard.mock.callCount(), 1);
  await assert.rejects(call('stop'), /belongs to this session/);
});

test('capture failure ends a clip with a note and disconnect discards its media', async (t) => {
  const { call, recording, encode, frame, timers } = fixture(t);
  await call('start');
  frame.mock.mockImplementationOnce(async () => {
    throw new Error('Tab navigated.');
  });
  [...timers.values()][0]();
  await setImmediate();
  assert.deepEqual(await call('stop'), { recordingId: id, status: 'stopped', note: 'Tab navigated.' });
  recording.disconnect('different');
  assert.equal(encode.discard.mock.callCount(), 0);
  recording.disconnect(owner);
  await setImmediate();
  assert.equal(encode.discard.mock.callCount(), 1);
});

test('a tab released between samples reports an interrupted recording even when Stop arrives immediately', async (t) => {
  const { call, grant, frame, encode } = fixture(t);
  await call('start');
  grant.abort(new Error('Tab closed'));
  const { note } = await call('stop');
  assert.match(note, /closed or stopped being shared/);
  assert.equal(frame.mock.callCount(), 1);
  assert.deepEqual(await call('export'), file);
  assert.equal(encode.finish.mock.callCount(), 1);
});

test('cancelling or disconnecting while a frame is pending discards the output', async (t) => {
  const { call, recording, encode, frame, timers } = fixture(t);
  await call('start');
  const frameResult = Promise.withResolvers();
  frame.mock.mockImplementationOnce(() => frameResult.promise);
  [...timers.values()][0]();
  await setImmediate();
  const cancelled = AbortSignal.abort(new Error('export cancelled'));
  const exporting = assert.rejects(call('export', {}, { signal: cancelled }), /export cancelled/);
  frameResult.reject(new Error('closing'));
  await exporting;
  assert.equal(encode.export.mock.callCount(), 0);
  recording.disconnect(owner);
  await setImmediate();
  assert.equal(encode.discard.mock.callCount(), 1);
});

test('a finished encoder failure remains available to stop and export callers', async (t) => {
  const { call, recording, encode } = fixture(t);
  encode.finish.mock.mockImplementationOnce(async () => {
    throw new Error('encode failed');
  });
  encode.discard.mock.mockImplementationOnce(async () => {
    throw new Error('discard failed');
  });
  await call('start');
  await assert.rejects(call('stop'), /encode failed/);
  recording.disconnect(owner);
  await setImmediate();
  assert.equal(encode.discard.mock.callCount(), 1);
});

test('grant release during the first encoded frame rolls back startup', async (t) => {
  const { call, grant, encode, stopOwned } = fixture(t);
  encode.add.mock.mockImplementationOnce(async () => grant.abort(new Error('Tab released')));
  await assert.rejects(call('start'), /Tab released/);
  assert.equal(stopOwned.mock.callCount(), 1);
  assert.equal(encode.discard.mock.callCount(), 1);
  await assert.rejects(call('stop'), /belongs to this session/);
});
