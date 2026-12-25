import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function passkeyRoundTrip(page) {
  return page.evaluate(`(async () => {
    const challenge = () => crypto.getRandomValues(new Uint8Array(32));
    const credential = await navigator.credentials.create({ publicKey: {
      challenge: challenge(),
      rp: { name: 'Fixture test' },
      user: { id: challenge(), name: 'fixture@example.test', displayName: 'Fixture user' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
    } });
    const assertion = await navigator.credentials.get({ publicKey: {
      challenge: challenge(),
      allowCredentials: [{ id: credential.rawId, type: 'public-key' }],
      userVerification: 'required'
    } });
    return { registered: credential.id === assertion.id, asserted: assertion.response.signature.byteLength > 0 };
  })()`);
}

async function run({ mcp, fixture, findPage, waitFor }) {
  const url = fixture.otherUrl('/virtual-authenticator');
  const { tabId } = await mcp.call('browser_open', { url });
  const page = await findPage(url);
  await waitFor(() => page.evaluate('document.readyState === "complete"'), 'the passkey test page');
  const args = { tabId, action: 'create', options: { residentKey: true, userVerification: true, verified: true } };
  const { authenticatorId } = await assertOutcome(mcp, { name: 'browser_webauthn', args }, (reply) => {
    assert.equal(reply.virtual, true);
    assert.equal(reply.protocol, 'ctap2');
    assert.equal(reply.credentialCount, 0);
  });
  await mcp.call('browser_tab', { tabId, action: 'focus' });
  await waitFor(() => page.evaluate('document.hasFocus()'), 'the passkey test page has browser focus');
  assert.deepEqual(await passkeyRoundTrip(page), { registered: true, asserted: true });
  const listed = await mcp.call('browser_webauthn', { tabId, action: 'list' });
  assert.equal(listed.authenticators[0].credentialCount, 1);
  assert.equal((await mcp.call('browser_webauthn', { tabId, action: 'remove', authenticatorId })).removed, true);
  assert.deepEqual((await mcp.call('browser_webauthn', { tabId, action: 'list' })).authenticators, []);
  await mcp.call('browser_webauthn', args);
  await mcp.call('browser_release_tab', { tabId });
  await mcp.call('browser_request_tab', { tabId });
  assert.deepEqual((await mcp.call('browser_webauthn', { tabId, action: 'list' })).authenticators, []);
}

export const virtualAuthenticator = {
  id: 'virtual-authenticator',
  title: 'Register and use a disposable Chrome passkey',
  browsers: ['chrome'],
  dpr: [1],
  run,
};
