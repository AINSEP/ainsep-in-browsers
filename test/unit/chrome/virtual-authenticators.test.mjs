import assert from 'node:assert/strict';
import test from 'node:test';
import { createChromeAuthenticators } from '../../../src/chrome/virtual-authenticators.js';

test('virtual authenticators use generated IDs, expose credential counts and clean up exact devices', async () => {
  const calls = [];
  let sequence = 0;
  const api = {
    debugger: {
      onEvent: { addListener() {}, removeListener() {} },
      onDetach: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {
        calls.push(['detach']);
      },
      async sendCommand(_, method, args) {
        calls.push([method, args]);
        if (method === 'WebAuthn.addVirtualAuthenticator') return { authenticatorId: 'vendor-' + ++sequence };
        if (method === 'WebAuthn.getCredentials')
          return { credentials: [{ privateKey: 'virtual-test-private-material' }] };
      },
    },
  };
  let created = 0;
  const authenticator = createChromeAuthenticators(api);
  const scope = { tabId: 7, signal: new AbortController().signal, newId: () => 'device-' + ++created };
  const { value, dispose } = await authenticator.open(scope);
  assert.equal(value.empty(), true);
  await assert.rejects(value.create({ protocol: 'u2f', residentKey: true }), /do not support/);
  const first = await value.create({ residentKey: true, userVerification: true });
  const second = await value.create();
  assert.equal(first.authenticatorId, 'device-1');
  assert.equal(second.virtual, true);
  assert.equal(first.protocol, 'ctap2');
  assert.equal(first.credentialCount, 0);
  assert.equal(
    (await value.configure(first.authenticatorId, { automaticPresence: false, verified: false })).verified,
    false,
  );
  const list = await value.list();
  assert.ok(list.every((item) => item.credentialCount === 1));
  assert.ok(!JSON.stringify(list).includes('virtual-test-private-material'));
  assert.equal(await value.remove(first.authenticatorId), true);
  assert.equal(await value.remove('other'), false);
  await dispose();
  assert.deepEqual(
    calls.filter(([name]) => name === 'WebAuthn.removeVirtualAuthenticator').map(([, args]) => args.authenticatorId),
    ['vendor-1', 'vendor-2'],
  );
  assert.ok(calls.some(([name]) => name === 'WebAuthn.disable'));
  assert.equal(authenticator.current(7), undefined);
});

test('failed virtual authenticator startup releases its debugger and failed updates restore device settings', async () => {
  const commands = [];
  let denied = true;
  const api = {
    debugger: {
      onEvent: { addListener() {}, removeListener() {} },
      onDetach: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {
        commands.push(['detach']);
      },
      async sendCommand(_, method, parameters) {
        commands.push([method, parameters]);
        if (method === 'WebAuthn.enable' && denied) throw new Error('Virtual authenticator unavailable');
        if (method === 'WebAuthn.setUserVerified') throw new Error('Test device rejected verification');
        if (method === 'WebAuthn.addVirtualAuthenticator') return { authenticatorId: 'vendor' };
        if (method === 'WebAuthn.getCredentials') return { credentials: [] };
      },
    },
  };
  const adapter = createChromeAuthenticators(api);
  const target = { tabId: 7, signal: new AbortController().signal, newId: () => 'device' };
  await assert.rejects(adapter.open(target), /Virtual authenticator unavailable/);
  assert.equal(adapter.current(7), undefined);
  assert.ok(commands.some(([method]) => method === 'detach'));
  denied = false;
  const { dispose, value } = await adapter.open(target);
  assert.throws(() => value.configure('missing', {}), /no longer available/);
  await assert.rejects(value.create({ verified: true }), /with user verification/);
  await value.create({ userVerification: true });
  await assert.rejects(
    value.configure('device', { automaticPresence: false, verified: false }),
    /rejected verification/,
  );
  assert.equal(commands.at(-1)[1].enabled, true);
  assert.equal((await value.list())[0].automaticPresence, true);
  await dispose();
});

test('U2F devices use their test transport and disappear immediately on debugger detach', async () => {
  let detached;
  const api = {
    debugger: {
      onEvent: { addListener() {}, removeListener() {} },
      onDetach: {
        addListener(handler) {
          detached = handler;
        },
        removeListener() {},
      },
      async attach() {},
      async detach() {},
      async sendCommand(_target, method) {
        if (method === 'WebAuthn.addVirtualAuthenticator') return { authenticatorId: 'temporary-device' };
      },
    },
  };
  const adapter = createChromeAuthenticators(api);
  const { value, dispose } = await adapter.open({
    tabId: 7,
    signal: new AbortController().signal,
    newId: () => 'public',
  });
  await assert.rejects(value.create({ protocol: 'u2f', userVerification: true }), /do not support/);
  const device = await value.create({ protocol: 'u2f' });
  assert.deepEqual({ protocol: device.protocol, transport: device.transport }, { protocol: 'u2f', transport: 'usb' });
  detached({ tabId: 7 });
  assert.equal(adapter.current(7), undefined);
  await dispose();
});

test('cancelled virtual authenticator startup closes its lease even if domain teardown fails', async () => {
  const cancel = new AbortController();
  const commands = [];
  const api = {
    debugger: {
      onEvent: { addListener() {}, removeListener() {} },
      onDetach: { addListener() {}, removeListener() {} },
      async attach() {},
      async detach() {
        commands.push('detach');
      },
      async sendCommand(_target, method) {
        commands.push(method);
        if (method === 'WebAuthn.enable') cancel.abort(new Error('Share ended during startup'));
        if (method === 'WebAuthn.disable') throw new Error('Renderer already left');
      },
    },
  };
  const adapter = createChromeAuthenticators(api);
  const scope = { tabId: 7, signal: cancel.signal, newId: () => 'device' };
  await assert.rejects(adapter.open(scope), /Share ended during startup/);
  assert.equal(adapter.current(7), undefined);
  assert.deepEqual(commands, ['WebAuthn.enable', 'WebAuthn.disable', 'detach']);
});
