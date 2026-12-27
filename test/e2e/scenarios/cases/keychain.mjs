import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { panelRequest } from '../../panel-request.mjs';

const original = 'fixture-key-"!\\|$';
const replacement = 'fixture-replacement';
const settings = (fixture) => ({
  name: 'Scenario Keychain',
  provider: 'openai',
  endpoint: fixture.url('/mock-model'),
  model: 'scenario',
});

function commands(panel) {
  return (type, input) => panelRequest(panel.evaluate, type, input);
}

async function saveFromForm(panel, fields) {
  await panel.evaluate(`document.getElementById('keys-tab').click()`);
  await panel.evaluate(`(() => {
    for (const [id, value] of Object.entries(${JSON.stringify(fields)})) document.getElementById(id).value = value;
  })()`);
  await panel.click('#model-form button[type=submit]');
}

function monitorProvider(fixture) {
  const received = [];
  fixture.model.handle = async (request, response) => {
    await text(request);
    received.push(request.headers.authorization);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: 'Fixture response' } }] }));
  };
  return received;
}

async function useSavedKey({ panel, waitFor }, { send, received }) {
  // Clear the extension's session cache to require a native get instead of a cached value.
  await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).storage.session.remove('ainsepKeySecrets')`);
  await send('start-chat', { prompt: 'Verify the saved key' });
  await waitFor(
    () => send('state').then(({ chat }) => chat?.messages.some(({ text }) => text === 'Fixture response')),
    'the fake provider reply',
  );
  assert.equal(received.length, 1);
  assert.ok(received[0] === `Bearer ${replacement}`, 'the provider should receive the replacement key');
}

async function checkPrivate(context, send) {
  const { tabId } = await context.openFixture('/next');
  const stores = await context.panel.evaluate(`(async () => {
    const api = globalThis.browser ?? globalThis.chrome;
    const [result] = await api.scripting.executeScript({
      target: { tabId: ${tabId} },
      func: async () => {
        const api = globalThis.browser ?? globalThis.chrome;
        const local = await api.storage.local.get(null);
        let sessionExposed = false;
        try {
          if (api.storage.session) {
            await api.storage.session.get(null);
            sessionExposed = true;
          }
        } catch { /* The namespace can be present without granting access. */ }
        return { local, sessionExposed };
      },
    });
    return { local: await api.storage.local.get(null), fromPage: result.result };
  })()`);
  assert.equal(stores.fromPage.sessionExposed, false);
  const logs = await readFile(join(context.scratch, 'native.stderr'), 'utf8');
  const observed = JSON.stringify({ stores, sidebar: await send('state'), logs });
  for (const value of [original, replacement]) {
    assert.ok(
      !observed.includes(value) && !observed.includes(JSON.stringify(value).slice(1, -1)),
      'key escaped its store',
    );
  }
}

async function fallbackKeys({ send, modeFile, input }) {
  for (const mode of ['failed', 'locked', 'missing', 'long']) {
    await writeFile(modeFile, mode);
    // The existing Keychain bound is 2048 characters including the endpoint binding.
    const key = mode === 'long' ? 'x'.repeat(3000) : 'fixture-temporary-key';
    const { keyId } = await send('key-save', { ...input, name: `Fixture ${mode}`, key });
    const { keys } = await send('state');
    assert.equal(keys.entries.find(({ id }) => id === keyId).storage, 'session');
    await send('key-delete', { keyId });
  }
}

async function run(context) {
  const { panel, fixture, scratch, waitFor } = context;
  const received = monitorProvider(fixture);
  const send = commands(panel);
  const directory = join(scratch, 'fake-keychain');
  await mkdir(directory);
  const modeFile = join(directory, 'mode');
  const input = settings(fixture);
  await saveFromForm(panel, { 'key-name': input.name, model: input.model, endpoint: input.endpoint, key: original });
  const entry = await waitFor(
    () => send('state').then(({ keys }) => keys?.entries[0]),
    'the API Keys tab to save the key via the native companion',
  );
  assert.equal(entry.storage, 'keychain');
  await writeFile(modeFile, 'slow');
  await send('key-save', { ...input, keyId: entry.id, key: replacement });
  await writeFile(modeFile, '');
  await send('key-default', { keyId: entry.id });
  await useSavedKey(context, { send, received });
  await checkPrivate(context, send);
  await send('key-delete', { keyId: entry.id });
  assert.deepEqual((await send('state')).keys.entries, []);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'entries.json'), 'utf8')), {});
  await fallbackKeys({ send, modeFile, input });
}

export const keychain = {
  id: 'sidebar-keychain',
  title: 'Save, replace, use and delete keys through the packaged native companion',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  fakeKeychain: true,
  run,
};
