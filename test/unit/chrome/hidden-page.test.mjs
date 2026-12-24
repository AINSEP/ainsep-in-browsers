import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createInteractionDriver } from '../../../src/chrome/interactions.js';
import { pageHidden } from '../../../src/core/page/visibility.js';
import { globals } from '../../fixtures/panel-dom.mjs';

const tabId = 7;
const point = { x: 40, y: 30 };
const focus = 'Emulation.setFocusEmulationEnabled';

function fixture(readHidden) {
  const events = [];
  const api = {
    scripting: {
      async executeScript({ target, func }) {
        assert.deepEqual(target, { tabId });
        assert.equal(func, pageHidden);
        return readHidden();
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

for (const [input, sent] of [
  ['hover', ['mouseMoved']],
  ['scroll', ['mouseMoved', 'mouseWheel']],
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
