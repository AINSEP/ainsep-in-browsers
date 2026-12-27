import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromeEmulation } from '../../../src/chrome/emulation.js';

function setup() {
  const calls = [];
  const detach = new Set();
  const api = {
    debugger: {
      onDetach: { addListener: (fn) => detach.add(fn), removeListener: (fn) => detach.delete(fn) },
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
  return { calls, detach, emulation: createChromeEmulation(api) };
}

test('an externally detached debugger invalidates its emulation handle before grant disposal', async () => {
  const { detach, emulation } = setup();
  const handle = await emulation.open({ tabId: 7, signal: new AbortController().signal });
  await handle.value.set({ timezone: 'Europe/Paris' });
  for (const handler of detach) handler({ tabId: 7 }, 'canceled_by_user');
  assert.equal(emulation.current(7), undefined);
  await handle.dispose();
  assert.equal(detach.size, 0);
});

test('a refused Network enable can be retried with the same emulation settings handle', async () => {
  let enables = 0;
  const api = {
    debugger: {
      onDetach: { addListener() {}, removeListener() {} },
      onEvent: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {},
      async sendCommand(_target, method) {
        if (method === 'Network.enable' && ++enables === 1) throw new Error('The renderer is changing');
      },
    },
  };
  const { value, dispose } = await createChromeEmulation(api).open({ tabId: 7, signal: new AbortController().signal });
  const settings = { network: { offline: true } };
  assert.equal((await value.set(settings)).failures[0].section, 'network');
  assert.deepEqual((await value.set(settings)).network, settings.network);
  assert.equal(enables, 2);
  await dispose();
});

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

test('modern Chrome emulation applies both network commands and reports section rollback failures', async () => {
  const calls = [];
  let failTimezone = false;
  let failMediaReset = false;
  const api = {
    debugger: {
      onDetach: { addListener() {}, removeListener() {} },
      onEvent: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {},
      async sendCommand(_target, method, args) {
        calls.push([method, args]);
        if (method === 'Emulation.setTimezoneOverride' && failTimezone)
          throw new Error('Unsupported timezone override');
        if (method === 'Emulation.setEmulatedMedia' && failMediaReset && args.media === '')
          throw new Error('Media rollback failed');
        if (method === 'Network.overrideNetworkState' && args?.offline === false && args.latency === 9)
          throw new Error('Browser rejected throttling');
      },
    },
  };
  const emulation = createChromeEmulation(api);
  const signal = new AbortController().signal;
  const session = await emulation.open({ tabId: 7, signal });
  await session.value.set(
    {
      touch: { enabled: true, maxTouchPoints: 4 },
      geolocation: { latitude: 1.2, longitude: 3.4 },
      cpuSlowdown: 3,
      network: { offline: true, uploadBytesPerSecond: 50 },
    },
    signal,
  );
  const offline = calls.find(([method]) => method === 'Network.overrideNetworkState');
  assert.equal(offline[1].offline, true);
  const failure = await session.value.set({ network: { latencyMs: 9 } }, signal);
  assert.equal(failure.failures[0].section, 'network');
  assert.equal(session.value.status().network.offline, true);
  assert.ok(calls.some(([method]) => method === 'Emulation.setGeolocationOverride'));
  failTimezone = true;
  failMediaReset = true;
  const failed = await session.value.set({ media: { type: 'print' }, timezone: 'bad' }, signal);
  assert.equal(failed.failures[0].section, 'timezone');
  assert.deepEqual(failed.rollbackFailed, ['timezone', 'media']);
  await session.dispose();
  assert.ok(calls.some(([method]) => method === 'Emulation.clearGeolocationOverride'));
  const closeTouch = calls.filter(([method]) => method === 'Emulation.setTouchEmulationEnabled').at(-1);
  assert.deepEqual(closeTouch[1], { enabled: false });
  assert.ok(calls.some(([method, args]) => method === 'Network.overrideNetworkState' && !args.offline));
  const aborted = AbortSignal.abort(new Error('Grant ended'));
  await assert.rejects(emulation.open({ tabId: 7, signal: aborted }), /Grant ended/);
});

test('older Chrome clears the partial network rule before falling back and tolerates a cancelled set', async () => {
  const calls = [];
  const api = {
    debugger: {
      onDetach: { addListener() {}, removeListener() {} },
      onEvent: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {},
      async sendCommand(_target, method, input) {
        calls.push([method, input]);
        if (method === 'Network.overrideNetworkState') throw Object.assign(new Error('Unknown'), { code: -32601 });
        if (method === 'Emulation.setEmulatedMedia' && input.media === 'screen') throw 'Unsupported media setting';
      },
    },
  };
  const { value, dispose } = await createChromeEmulation(api).open({ tabId: 7, signal: new AbortController().signal });
  await value.set({ network: undefined });
  assert.deepEqual(calls, []);
  await value.set({ network: { latencyMs: 9 } });
  assert.deepEqual(
    calls.slice(-2).map(([method]) => method),
    ['Network.emulateNetworkConditionsByRule', 'Network.emulateNetworkConditions'],
  );
  assert.deepEqual(calls.at(-2)[1].matchedNetworkConditions, []);
  const failed = await value.set({ media: { type: 'screen' } });
  assert.equal(failed.failures[0].message, 'Unsupported media setting');
  const cancelled = AbortSignal.abort(new Error('Call ended'));
  await assert.rejects(value.set({ viewport: { width: 100, height: 100 } }, cancelled), /Call ended/);
  await dispose();
});
