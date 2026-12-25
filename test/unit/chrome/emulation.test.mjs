import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromeEmulation } from '../../../src/chrome/emulation.js';

function setup() {
  const calls = [];
  const api = {
    debugger: {
      onDetach: { addListener() {}, removeListener() {} },
      onEvent: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {
        calls.push(['detach']);
      },
      async sendCommand(_target, method, parameters) {
        calls.push([method, parameters]);
        if (method === 'Emulation.setTimezoneOverride' && parameters.timezoneId === 'bad')
          throw new Error('Unsupported time zone');
        if (method === 'Network.emulateNetworkConditionsByRule') throw new Error("Method wasn't found");
      },
    },
  };
  return { calls, emulation: createChromeEmulation(api) };
}

test('device settings merge, rollback and reset through the shared Chrome debugger lease', async () => {
  const { calls, emulation } = setup();
  const signal = new AbortController().signal;
  const { value, dispose } = await emulation.open({ tabId: 7, signal });
  assert.equal(emulation.current(7), value);
  const viewport = { width: 720, height: 390, orientation: 'landscape', deviceScaleFactor: 1.5 };
  const first = await value.set({ viewport, locale: 'fr-fr', timezone: 'Europe/Paris' }, signal);
  assert.deepEqual(first.applied, ['viewport', 'locale', 'timezone']);
  assert.deepEqual(calls.find(([method]) => method === 'Emulation.setLocaleOverride')[1], { locale: 'fr_FR' });
  const failed = await value.set({ viewport: { width: 600, height: 900 }, timezone: 'bad' }, signal);
  assert.equal(failed.failures[0].section, 'timezone');
  assert.deepEqual(value.status().viewport, viewport);
  assert.equal(calls.at(-1)[1].width, viewport.width);
  await value.set({ network: { latencyMs: 1.5, downloadBytesPerSecond: 123.5, offline: true } }, signal);
  assert.deepEqual(calls.at(-1), [
    'Network.emulateNetworkConditions',
    {
      latency: 1.5,
      offline: true,
      downloadThroughput: 123.5,
      uploadThroughput: -1,
    },
  ]);
  assert.ok(calls.some(([method]) => method === 'Network.enable'));
  await value.set({ network: undefined }, signal);
  assert.equal(calls.at(-1)[0], 'Network.disable');
  assert.deepEqual(value.status().applied, ['viewport', 'locale', 'timezone']);
  await dispose();
  assert.equal(calls.at(-1)[0], 'detach');
  assert.equal(emulation.current(7), undefined);
});
