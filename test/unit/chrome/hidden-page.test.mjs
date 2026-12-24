import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createInteractionDriver } from '../../../src/chrome/interactions.js';
import { pageHidden, scrollEnded, watchScroll } from '../../../src/core/page/visibility.js';
import { globals } from '../../fixtures/panel-dom.mjs';

const tabId = 7;
const point = { x: 40, y: 30 };
const focus = 'Emulation.setFocusEmulationEnabled';

function fixture(readHidden, runScript = async () => {}) {
  const events = [];
  const api = {
    scripting: {
      async executeScript({ target, func, args }) {
        assert.deepEqual(target, { tabId });
        if (func === pageHidden) return readHidden();
        events.push([func.name, ...args].join(' '));
        return runScript();
      },
    },
    debugger: {
      async attach() {},
      async detach() {
        events.push('detach');
      },
      async sendCommand(_target, method, params) {
        events.push(method === focus ? `focus ${params.enabled}` : params.type);
      },
    },
  };
  const driver = createInteractionDriver(api);
  const scope = { tabId, check: async () => {} };
  return {
    api,
    events,
    hover: () => driver.pointer({ ...scope, start: async () => point }),
    scroll: () => driver.wheel({ ...scope, point, direction: 'down', pixels: 300 }),
  };
}

for (const [visibilityState, hidden] of [
  ['hidden', true],
  ['visible', false],
]) {
  test(`a ${visibilityState} page reports whether it is hidden`, (t) => {
    globals(t, { document: { visibilityState } });
    assert.equal(pageHidden(), hidden);
  });
}

const wholeScroll = ['watchScroll', 'mouseMoved', 'mouseWheel', 'scrollEnded 2000'];
for (const [input, sent] of [
  ['hover', ['mouseMoved']],
  ['scroll', wholeScroll],
]) {
  test(`a ${input} on a hidden page makes the page draw before any mouse input`, async () => {
    const { events, ...actions } = fixture(async () => [{ result: true }]);
    assert.equal((await actions[input]()).dispatched, true);
    assert.deepEqual(events, ['focus true', ...sent, 'detach']);
  });

  test(`a ${input} on a hidden page stops the emulation when the debugger stays attached`, async () => {
    const { api, events, ...actions } = fixture(async () => [{ result: true }]);
    const log = await acquireDebugger(api, { tabId, kind: 'log' });
    await actions[input]();
    assert.deepEqual(events, ['focus true', ...sent, 'focus false']);
    await log.close();
  });
}

test('a scroll is reported even if the page cannot tell when it ends', async () => {
  const { events, scroll } = fixture(
    async () => [{ result: true }],
    async () => {
      throw new Error('No tab with id: 7.');
    },
  );
  assert.equal((await scroll()).dispatched, true);
  assert.deepEqual(events, ['focus true', ...wholeScroll, 'detach']);
});

test('the wait after a scroll ends with the scroll or at its limit', async (t) => {
  const document = new EventTarget();
  globals(t, { document, __ainsepScrollEnd: undefined });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  watchScroll();
  document.dispatchEvent(new Event('scrollend'));
  assert.equal(await scrollEnded(2000), undefined, 'a scroll that ended before the wait still counts');
  watchScroll();
  let ended = false;
  const waiting = scrollEnded(2000).then(() => {
    ended = true;
  });
  t.mock.timers.tick(1999);
  await Promise.resolve();
  assert.equal(ended, false);
  t.mock.timers.tick(1);
  await waiting;
});

test('a scroll on a visible page does not wait for its end', async () => {
  const { events, scroll } = fixture(async () => [{ result: false }]);
  await scroll();
  assert.deepEqual(events, ['mouseMoved', 'mouseWheel', 'detach']);
});

for (const [label, readHidden] of [
  ['is visible', async () => [{ result: false }]],
  ['gives no result', async () => []],
  [
    'refuses the check',
    async () => {
      throw new Error('Cannot access contents of the page.');
    },
  ],
]) {
  test(`a page that ${label} gets its mouse input without focus emulation`, async () => {
    const { events, hover } = fixture(readHidden);
    await hover();
    assert.deepEqual(events, ['mouseMoved', 'detach']);
  });
}
