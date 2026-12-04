import assert from 'node:assert/strict';
import test from 'node:test';
import { wheel } from '../../../src/chrome/wheel-input.js';

const point = { x: 40, y: 30 };

function fixture(onCommand = () => {}) {
  const events = [];
  const api = {
    debugger: {
      async attach({ tabId }) {
        events.push({ attach: tabId });
      },
      async detach({ tabId }) {
        events.push({ detach: tabId });
      },
      async sendCommand(_target, method, params) {
        events.push({ method, params });
        return onCommand(params);
      },
    },
  };
  return { events, scroll: (args) => wheel(api, { tabId: 7, check: async () => {}, point, pixels: 300, ...args }) };
}

for (const [direction, deltaX, deltaY] of [
  ['up', 0, -300],
  ['down', 0, 300],
  ['left', -300, 0],
  ['right', 300, 0],
]) {
  test(`a ${direction} scroll moves to the point and sends one wheel event`, async () => {
    const { events, scroll } = fixture();
    assert.deepEqual(await scroll({ direction }), {
      dispatched: true,
      observed: 'Chrome received the approved wheel scroll. Check the page for its new position.',
    });
    assert.deepEqual(events, [
      { attach: 7 },
      {
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', ...point, button: 'none', buttons: 0, clickCount: 0 },
      },
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', ...point, deltaX, deltaY } },
      { detach: 7 },
    ]);
  });
}

for (const [label, args, message] of [
  ['an unknown direction', { direction: 'diagonal' }, 'Choose a supported scroll direction and distance.'],
  ['a fractional distance', { direction: 'down', pixels: 1.5 }, 'Choose a supported scroll direction and distance.'],
  ['a zero distance', { direction: 'down', pixels: 0 }, 'Choose a supported scroll direction and distance.'],
  ['a missing point', { direction: 'down', point: undefined }, 'The pointer target is outside the supported viewport.'],
  [
    'a point beyond the viewport limit',
    { direction: 'down', point: { x: 20_000, y: 0 } },
    'The pointer target is outside the supported viewport.',
  ],
]) {
  test(`${label} is rejected before attaching`, async () => {
    const { events, scroll } = fixture();
    await assert.rejects(scroll(args), { message });
    assert.deepEqual(events, []);
  });
}

test('a document change before the wheel event withholds it', async () => {
  const { events, scroll } = fixture();
  let checks = 0;
  const check = async () => {
    if (checks++ === 2) throw new Error('The page changed.');
  };
  await assert.rejects(scroll({ direction: 'down', check }), { message: 'The page changed.' });
  assert.deepEqual(
    events.map(({ params }) => params?.type),
    [undefined, 'mouseMoved', undefined],
  );
});

for (const [eventType, expected] of [
  ['mouseMoved', 'reject'],
  ['mouseWheel', 'queue'],
]) {
  test(`a dialog opened by the ${eventType} event ${expected}s the call`, { timeout: 3_000 }, async (t) => {
    const opening = Promise.withResolvers();
    const close = t.mock.fn();
    const { events, scroll } = fixture((params) => {
      if (params.type !== eventType) return undefined;
      opening.resolve();
      return new Promise(() => {});
    });
    const result = scroll({ direction: 'down', dialogOpening: () => ({ result: opening.promise, close }) });
    if (expected === 'reject') {
      await assert.rejects(result, {
        message: 'A JavaScript dialog opened before any pointer input was sent. Handle it before continuing.',
      });
    } else {
      assert.deepEqual(await result, {
        dispatched: 'queued',
        requiresDialog: true,
        observed: 'A JavaScript dialog opened during pointer input. Handle it before continuing.',
      });
    }
    assert.equal(close.mock.callCount(), 1);
    assert.deepEqual(events.at(-1), { detach: 7 });
  });
}
