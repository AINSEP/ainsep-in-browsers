import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger, withDebugger } from '../../../src/chrome/debugger-lease.js';
import { pointerModifierMask } from '../../../src/chrome/keyboard-input.js';
import { beginPointer } from '../../../src/chrome/pointer-hold.js';

const tabId = 14;
const point = { x: 15, y: 20 };
const end = { x: 35, y: 45 };

function fixture(perform = () => undefined) {
  const calls = [];
  const api = {
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_target, method, params) {
        calls.push({ method, ...params });
        return perform(params ?? {});
      },
    },
  };
  const life = new AbortController();
  const call = new AbortController();
  const start = {
    tabId,
    point,
    button: 'middle',
    modifiers: ['shift', 'alt'],
    signal: call.signal,
    lifetime: life.signal,
    cancelSignal: call.signal,
    check: async () => {},
  };
  return { api, calls, life, call, start };
}

test('pointer masks use the same bit for each modifier as the native keyboard', () => {
  const keys = [
    ['alt', 1],
    ['ctrl', 2],
    ['meta', 4],
    ['shift', 8],
  ];
  for (let expected = 0; expected < 16; expected++) {
    const modifiers = keys.filter(([, bit]) => expected & bit).map(([name]) => name);
    assert.equal(pointerModifierMask(modifiers), expected);
  }
  assert.equal(pointerModifierMask(), 0);
});

test('a held press can share the tab with capture, log, dialog and recording leases', async () => {
  const { api, calls, start, call } = fixture();
  const held = await beginPointer(api, start);
  call.abort(new Error('The press call ended.'));
  const watch = await acquireDebugger(api, { tabId, kind: 'watch' });
  const log = await acquireDebugger(api, { tabId, kind: 'log' });
  await withDebugger(api, { tabId, kind: 'operation' }, (lease) => lease.send('Page.captureScreenshot'));
  const recording = await acquireDebugger(api, { tabId, kind: 'recording' });
  const { signal } = new AbortController();
  const request = { signal, check: async () => {} };
  assert.equal((await held.move({ ...request, position: { point: end } })).trusted, true);
  await held.release({ ...request, position: { point: end, modifiers: [] } });
  await Promise.all([held.close(), watch.close(), log.close(), recording.close()]);
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['Input.dispatchMouseEvent', 'Page.captureScreenshot', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent'],
  );
  assert.deepEqual(
    calls.filter(({ button }) => button).map(({ type, x, buttons, modifiers }) => [type, x, buttons, modifiers]),
    [
      ['mousePressed', point.x, 4, 9],
      ['mouseMoved', end.x, 4, 9],
      ['mouseReleased', end.x, 0, 0],
    ],
  );
});

test('document loss and close cancel dragging and clear the button without a click sequence', async () => {
  const { api, calls, life, start } = fixture();
  const held = await beginPointer(api, start);
  const request = { signal: start.signal, check: start.check, position: { point: end } };
  await held.move(request);
  life.abort();
  await held.close();
  assert.deepEqual(
    calls.slice(-3).map(({ method, type, x, y, clickCount }) => [method, type, x, y, clickCount]),
    [
      ['Input.cancelDragging', undefined, undefined, undefined, undefined],
      ['Input.dispatchMouseEvent', 'mousePressed', -40, -40, 0],
      ['Input.dispatchMouseEvent', 'mouseReleased', -40, -40, 0],
    ],
  );
  assert.equal(calls.filter(({ type }) => type === 'mouseReleased').length, 1);
});

test('a failed native drag cancel still resets and clears the held button', async () => {
  const { api, calls, start } = fixture();
  const send = api.debugger.sendCommand;
  api.debugger.sendCommand = async (target, method, params) => {
    const result = await send(target, method, params);
    if (method === 'Input.cancelDragging') throw new Error('Drag cancel failed.');
    return result;
  };
  const held = await beginPointer(api, start);
  await held.close();
  assert.deepEqual(
    calls.map(({ method, type, clickCount }) => [type ?? method, clickCount]),
    [
      ['mousePressed', 1],
      ['Input.cancelDragging', undefined],
      ['mousePressed', 0],
      ['mouseReleased', 0],
    ],
  );
});

test('forced debugger recovery releases a hidden page press and restores focus before detaching', async () => {
  const { api, calls, start } = fixture();
  api.scripting = { executeScript: async () => [{ result: true }] };
  api.debugger.detach = async () => calls.push({ method: 'detached' });
  const held = await beginPointer(api, start);
  const recovery = await acquireDebugger(api, { tabId, kind: 'routes' });
  assert.deepEqual(await recovery.recover(), ['pointerHold', 'routes']);
  await held.close();
  await recovery.close();
  assert.deepEqual(calls.slice(-3), [
    {
      method: 'Input.dispatchMouseEvent',
      type: 'mouseReleased',
      x: -40,
      y: -40,
      button: 'middle',
      buttons: 0,
      modifiers: 9,
      clickCount: 0,
    },
    { method: 'Emulation.setFocusEmulationEnabled', enabled: false },
    { method: 'detached' },
  ]);
});

test('a failed final release closes the lease and attempts the event once', async () => {
  const { api, calls, start } = fixture(({ type }) => {
    if (type === 'mouseReleased') throw new Error('Release failed.');
  });
  const held = await beginPointer(api, start);
  await assert.rejects(held.release({ ...start, position: {} }), { message: 'Release failed.' });
  await held.close();
  assert.equal(calls.filter(({ type }) => type === 'mouseReleased').length, 1);
});

test('concurrent requests cannot release the same native press twice', async () => {
  const delivery = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const { api, calls, start } = fixture(({ type }) => {
    if (type === 'mouseReleased') {
      sent.resolve();
      return delivery.promise;
    }
  });
  const held = await beginPointer(api, start);
  const request = { ...start, position: { point: end } };
  const first = held.release(request);
  await sent.promise;
  const second = held.release(request);
  delivery.resolve();
  await Promise.allSettled([first, second]);
  assert.equal(calls.filter(({ type }) => type === 'mouseReleased').length, 1);
});

test('a failed native press reports uncertain delivery and cleans up', async () => {
  const { api, calls, start } = fixture(({ type, clickCount }) => {
    if (type === 'mousePressed' && clickCount) throw new Error('Press failed.');
  });
  const handle = await beginPointer(api, start);
  assert.deepEqual(handle.receipt, { trusted: true, dispatched: 'unknown', error: 'Press failed.' });
  assert.deepEqual(
    calls.map(({ method, type }) => type ?? method),
    ['mousePressed', 'Input.cancelDragging', 'mousePressed', 'mouseReleased'],
  );
  await assert.rejects(
    beginPointer(api, {
      ...start,
      check: async () => {
        throw new Error('Moved.');
      },
    }),
    {
      message: 'Moved.',
    },
  );
});

test('a watched dialog can return while the press still owns its lease', async () => {
  const opened = Promise.withResolvers();
  const { api, calls, start } = fixture(({ type, clickCount }) => {
    if (type === 'mousePressed' && clickCount) {
      opened.resolve();
      return new Promise(() => {});
    }
  });
  const handle = await beginPointer(api, {
    ...start,
    dialogOpening: () => ({ result: opened.promise, close() {} }),
  });
  assert.equal(handle.receipt.dispatched, 'queued');
  assert.equal(handle.receipt.requiresDialog, true);
  await handle.close();
  assert.deepEqual(
    calls.map(({ method, type }) => type ?? method),
    ['mousePressed', 'Input.cancelDragging', 'mousePressed', 'mouseReleased'],
  );
});
