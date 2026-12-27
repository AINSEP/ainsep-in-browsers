import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeSecrets } from '../../../src/core/native-secrets.js';

const unavailable = { message: 'The companion cannot store keys.' };

function setup() {
  const posted = [];
  const timers = new Map();
  const state = { connected: true, next: 0 };
  const secrets = createNativeSecrets(() => state.connected, {
    setTimeout: (run) => {
      timers.set(++state.next, run);
      return state.next;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  return { secrets, posted, timers, state, channel: { post: (message) => posted.push(message) } };
}

test('requests wait for the matching companion reply', async () => {
  const { secrets, posted, timers, channel } = setup();
  secrets.attach(channel, true);
  assert.equal(secrets.available(), true);
  const written = secrets.request('set', 'entry-1', 'sample-secret');
  const read = secrets.request('get', 'entry-1');
  assert.deepEqual(posted, [
    { type: 'secret', id: '1', op: 'set', key: 'entry-1', value: 'sample-secret' },
    { type: 'secret', id: '2', op: 'get', key: 'entry-1' },
  ]);
  secrets.receive({ id: '2', ok: true, value: 'sample-secret' });
  secrets.receive({ id: '1', ok: false });
  secrets.receive({ id: '9', ok: true });
  secrets.receive({ id: '9', ok: false });
  assert.equal(await read, 'sample-secret');
  await assert.rejects(written, unavailable);
  assert.equal(timers.size, 0);
});

test('a disconnected, older or silent companion rejects requests', async () => {
  const { secrets, posted, timers, state, channel } = setup();
  await assert.rejects(secrets.request('get', 'entry-1'), unavailable);
  secrets.attach(channel, false);
  assert.equal(secrets.available(), false);
  secrets.attach(channel, true);
  state.connected = false;
  assert.equal(secrets.available(), false);
  state.connected = true;
  const silent = secrets.request('get', 'entry-1');
  [...timers.values()][0]();
  await assert.rejects(silent, unavailable);
  const cut = secrets.request('get', 'entry-1');
  secrets.detach();
  await assert.rejects(cut, unavailable);
  assert.equal(posted.length, 2);
});

test('default timers are used when none are injected', async () => {
  const secrets = createNativeSecrets(() => true);
  const posted = [];
  secrets.attach({ post: (message) => posted.push(message) }, true);
  const request = secrets.request('delete', 'entry-1');
  secrets.receive({ id: posted[0].id, ok: true });
  assert.equal(await request, undefined);
});
