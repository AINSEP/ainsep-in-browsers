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
    runtime: { getPlatformInfo: async () => ({ os: 'linux' }) },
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
        events.push(method === focus ? `focus ${params.enabled}` : (params?.type ?? method));
      },
    },
  };
  const driver = createInteractionDriver(api);
  const scope = { tabId, check: async () => {} };
  return {
    api,
    events,
    driver,
    scope,
    hover: () => driver.pointer({ ...scope, start: async () => point }),
    scroll: () => driver.wheel({ ...scope, point, direction: 'down', pixels: 300 }),
  };
}

for (const [method, options, sent] of [
  ['typeText', { text: 'aé', pacing: 0 }, ['keyDown', 'keyUp', 'Input.insertText']],
  ['keys', { keys: 'Enter', repeat: 1 }, ['keyDown', 'keyUp']],
  ['insertText', { text: 'abc' }, ['Input.insertText']],
  ['keyboard', { key: 'Tab', shift: true, prepare: async () => {} }, ['rawKeyDown', 'rawKeyDown', 'keyUp', 'keyUp']],
]) {
  test(`${method} prepares a hidden tab before checking focus and restores it on a shared attachment`, async () => {
    const { api, driver, events, scope } = fixture(async () => [{ result: true }]);
    const log = await acquireDebugger(api, { tabId, kind: 'log' });
    const verify = async () => {
      assert.equal(events[0], 'focus true');
    };
    try {
      assert.equal((await driver[method]({ ...scope, ...options, verify })).dispatched, true);
      assert.deepEqual(events, ['focus true', ...sent, 'focus false']);
      log.check();
    } finally {
      await log.close();
    }
  });
}

test('typing stops before sending any characters when emulation moves focus to an unsuitable field', async () => {
  const { api, driver, events, scope } = fixture(async () => [{ result: true }]);
  const log = await acquireDebugger(api, { tabId, kind: 'log' });
  const verify = async () => {
    if (events.includes('focus true')) throw new Error('Focus moved.');
  };
  try {
    await assert.rejects(driver.typeText({ ...scope, text: 'abc', pacing: 0, verify }), /Focus moved/);
    assert.deepEqual(events, ['focus true', 'focus false']);
  } finally {
    await log.close();
  }
});

test('typing prepares a page that becomes hidden between characters', async () => {
  let hidden = false;
  const { driver, events, scope } = fixture(async () => [{ result: hidden }]);
  const verify = async () => {
    hidden = true;
  };
  assert.equal((await driver.typeText({ ...scope, text: 'ab', pacing: 0, verify })).typedCharacters, 2);
  assert.deepEqual(events, ['keyDown', 'keyUp', 'focus true', 'keyDown', 'keyUp', 'detach']);
});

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

test('releasing Page from a watch leaves focus emulation owned by the input operation', async () => {
  const { api, driver, events, scope } = fixture(async () => [{ result: true }]);
  const log = await acquireDebugger(api, { tabId, kind: 'log' });
  const watch = await acquireDebugger(api, { tabId, kind: 'watch' });
  await watch.acquireDomain('Page').ready;
  await driver.insertText({
    ...scope,
    text: 'text',
    verify: async () => {
      await watch.close();
      assert.deepEqual(events, ['Page.enable', 'focus true', 'Page.disable']);
    },
  });
  assert.deepEqual(events, ['Page.enable', 'focus true', 'Page.disable', 'Input.insertText', 'focus false']);
  await log.close();
});
