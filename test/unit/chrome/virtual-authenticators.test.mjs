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
