import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeSecrets, keyStore, sampleEntry } from '../../fixtures/model-keys.mjs';

const compatible = { name: 'Local', provider: 'openai', endpoint: 'http://localhost:1234/v1', model: 'local' };
const connect = { message: 'Connect the companion to use this saved key.' };
const anthropicSecret = 'anthropic|https://api.anthropic.com|sample-secret';
const localSecret = 'openai|http://localhost:1234|sample-secret';
const elsewhere = { message: 'That key was saved for another server. Enter it again.' };

test('a key goes to the Keychain and no list or stored record carries it', async () => {
  let changes = 0;
  const { keys, trusted, secrets } = keyStore({ onChange: () => changes++ });
  assert.deepEqual(await keys.list(), { persistent: true, defaultId: undefined, entries: [] });
  const id = await keys.save({ ...sampleEntry, effort: 'high' });
  assert.equal(secrets.items.get(id), anthropicSecret);
  const listed = await keys.list();
  assert.deepEqual(listed.entries, [
    {
      id,
      name: 'Work',
      provider: 'anthropic',
      endpoint: '',
      model: 'sample-model',
      effort: 'high',
      storage: 'keychain',
      ready: true,
    },
  ]);
  assert.equal(listed.defaultId, id);
  assert.doesNotMatch(JSON.stringify([listed, trusted.values]), /sample-secret/);
  assert.equal((await keys.resolve(id)).effort, 'high');
  assert.equal(changes, 1);
});

test('a restart reads the key back from the Keychain through the companion', async () => {
  const first = keyStore();
  await first.keys.save(sampleEntry);
  const later = keyStore({ trusted: first.trusted, secrets: first.secrets });
  assert.equal((await later.keys.list()).entries[0].ready, true);
  const config = { id: 'key-1', provider: 'anthropic', endpoint: '', model: 'sample-model', key: 'sample-secret' };
  assert.deepEqual(await later.keys.resolve(), config);
  later.secrets.state.online = false;
  assert.deepEqual(await later.keys.resolve('key-1'), config);
});

test('a Keychain key waits for the companion and reports a removed item', async () => {
  const first = keyStore();
  await first.keys.save(sampleEntry);
  const later = keyStore({ trusted: first.trusted, secrets: first.secrets });
  later.secrets.state.online = false;
  assert.equal((await later.keys.list()).entries[0].ready, false);
  await assert.rejects(later.keys.resolve(), connect);
  later.secrets.state.online = true;
  later.secrets.items.clear();
  await assert.rejects(later.keys.resolve(), { message: 'That saved key was not found. Enter it again.' });
});

test('without the companion a key lasts for the browser session and can move to the Keychain later', async () => {
  const secrets = fakeSecrets({ online: false });
  const { keys, trusted, session } = keyStore({ secrets });
  const id = await keys.save(sampleEntry);
  assert.deepEqual([(await keys.list()).persistent, (await keys.list()).entries[0].storage], [false, 'session']);
  assert.equal((await keys.resolve(id)).key, 'sample-secret');

  const restarted = keyStore({ trusted, secrets });
  assert.equal((await restarted.keys.list()).entries[0].ready, false);
  await assert.rejects(restarted.keys.resolve(id), { message: /earlier browser session/ });
  secrets.state.online = true;
  await restarted.keys.save({ ...sampleEntry, keyId: id, key: '' });
  assert.equal((await restarted.keys.list()).entries[0].storage, 'session');

  const current = keyStore({ trusted, session, secrets });
  await current.keys.save({ ...sampleEntry, keyId: id, key: '', name: 'Renamed' });
  assert.equal(secrets.items.get(id), anthropicSecret);
  assert.equal((await current.keys.list()).entries[0].storage, 'keychain');
});

test('an edit keeps its key only for the same server', async () => {
  const { keys, secrets } = keyStore();
  const keyId = await keys.save({ ...compatible, key: 'sample-secret' });
  await keys.save({ ...compatible, keyId, model: 'other', endpoint: 'http://localhost:1234/v2', key: ' ' });
  assert.equal(secrets.items.get(keyId), localSecret);
  const moved = { ...compatible, keyId, endpoint: 'https://elsewhere.test/v1' };
  await assert.rejects(keys.save(moved), { message: /when you change the provider or endpoint/ });
  await keys.save({ ...moved, key: 'next-secret' });
  assert.equal(secrets.items.get(keyId), 'openai|https://elsewhere.test|next-secret');
  assert.equal((await keys.list()).entries[0].endpoint, 'https://elsewhere.test/v1');
});

test('a compatible endpoint may have no key and other providers need one', async () => {
  const { keys } = keyStore();
  const keyId = await keys.save(compatible);
  assert.equal((await keys.resolve(keyId)).key, '');
  assert.equal((await keys.list()).entries[0].ready, true);
  await keys.save({ ...compatible, keyId, endpoint: 'https://elsewhere.test/v1' });
  await assert.rejects(keys.save({ ...sampleEntry, key: '' }), { message: 'Enter an API key.' });
  await assert.rejects(keys.save({ ...sampleEntry, keyId, key: '' }), { message: 'Enter an API key.' });
  await keys.remove(keyId);
  assert.deepEqual((await keys.list()).entries, []);
});

test('entry details are checked before anything is stored', async () => {
  const { keys, secrets } = keyStore();
  for (const [fields, message] of [
    [{ name: ' ' }, 'Enter a name for this key.'],
    [{ name: undefined }, 'Enter a name for this key.'],
    [{ provider: 'other' }, 'Choose a model provider.'],
    [{ model: undefined }, 'Enter a model ID.'],
    [{ provider: 'openai', endpoint: undefined }, /Invalid URL/],
    [{ keyId: 'gone' }, 'That saved key no longer exists.'],
  ]) {
    await assert.rejects(keys.save({ ...sampleEntry, ...fields }), { message });
  }
  assert.equal(secrets.items.size, 0);
  await keys.save({ ...sampleEntry, name: 'n'.repeat(500), model: 'm'.repeat(500) });
  assert.equal((await keys.list()).entries[0].name.length, 500, 'a long name and model ID are kept');
});

test('the default follows a removal and the removed key leaves the Keychain', async () => {
  const { keys, secrets } = keyStore();
  const first = await keys.save(sampleEntry);
  const second = await keys.save({ ...sampleEntry, name: 'Home' });
  await keys.setDefault(second);
  assert.equal((await keys.list()).defaultId, second);
  await assert.rejects(keys.setDefault('gone'), { message: 'That saved key no longer exists.' });
  await keys.remove('gone');
  await keys.remove(second);
  assert.equal((await keys.list()).defaultId, first);
  await keys.remove(first);
  assert.deepEqual(await keys.list(), { persistent: true, defaultId: undefined, entries: [] });
  assert.equal(secrets.items.size, 0);
  await assert.rejects(keys.resolve(), { message: 'Choose a saved API key.' });
});

test('a removal made while the companion is away reaches the Keychain later', async () => {
  const { keys, secrets } = keyStore();
  const first = await keys.save(sampleEntry);
  await keys.save({ ...sampleEntry, name: 'Home' });
  secrets.state.online = false;
  await keys.remove(first);
  secrets.state.online = true;
  secrets.state.broken = true;
  await keys.list();
  assert.equal(secrets.items.size, 2);
  secrets.state.broken = false;
  await keys.list();
  assert.equal(secrets.items.size, 1);
});

test('a key replaced while the Keychain fails leaves no old value behind', async () => {
  const { keys, secrets } = keyStore();
  const keyId = await keys.save(sampleEntry);
  secrets.state.broken = true;
  await keys.save({ ...sampleEntry, keyId, key: 'next-secret' });
  assert.equal((await keys.resolve(keyId)).key, 'next-secret');
  secrets.state.broken = false;
  await keys.list();
  assert.equal(secrets.items.size, 0);
});

test('a failed change does not block the next one', async () => {
  const { keys } = keyStore();
  const failed = keys.save({ ...sampleEntry, key: '' });
  const saved = keys.save(sampleEntry);
  await assert.rejects(failed);
  assert.equal(await saved, 'key-2');
});

test('a write that lands but reports failure is still deleted', async () => {
  const { keys, secrets } = keyStore();
  secrets.state.unconfirmed = true;
  const keyId = await keys.save(sampleEntry);
  assert.equal(secrets.items.size, 1);
  assert.equal((await keys.resolve(keyId)).key, 'sample-secret');
  await keys.remove(keyId);
  await keys.list();
  assert.equal(secrets.items.size, 0);
});

test('a write that lands after its cleanup is deleted with the entry', async () => {
  const { keys, trusted, secrets } = keyStore();
  secrets.state.broken = true;
  const keyId = await keys.save(sampleEntry);
  await keys.save({ ...sampleEntry, keyId, key: 'next-secret' });
  assert.deepEqual(trusted.values.ainsepKeys.orphans, [keyId]);
  secrets.state.broken = false;
  await keys.list();
  secrets.items.set(keyId, anthropicSecret);
  await keys.remove(keyId);
  await keys.list();
  assert.equal(secrets.items.size, 0);
});

test('an entry changed outside the sidebar cannot send its key to another server', async () => {
  const first = keyStore();
  const keyId = await first.keys.save({ ...compatible, key: 'sample-secret' });
  const entry = first.trusted.values.ainsepKeys.entries[0];
  entry.endpoint = 'https://elsewhere.test/v1';
  await assert.rejects(first.keys.resolve(keyId), elsewhere);
  // Saving the changed entry without retyping the key keeps the key tied to its first server.
  await first.keys.save({ ...compatible, endpoint: entry.endpoint, keyId });
  await assert.rejects(first.keys.resolve(keyId), elsewhere);
  const later = keyStore({ trusted: first.trusted, secrets: first.secrets });
  await assert.rejects(later.keys.resolve(keyId), elsewhere);
});

test('an entry’s model and effort change without entering its key again', async () => {
  const { keys } = keyStore();
  await assert.rejects(keys.tune({ effort: 'max' }), { message: 'That saved key no longer exists.' });
  const id = await keys.save(sampleEntry);
  const changed = { keyId: id, provider: 'anthropic', model: 'sample-model', effort: 'max' };
  assert.deepEqual(await keys.tune({ effort: 'max' }), changed);
  assert.deepEqual(await keys.tune({ keyId: id, model: 'other-model' }), { ...changed, model: 'other-model' });
  assert.deepEqual(await keys.resolve(id), {
    id,
    provider: 'anthropic',
    endpoint: '',
    model: 'other-model',
    effort: 'max',
    key: 'sample-secret',
  });
  await assert.rejects(keys.tune({ effort: 'minimal' }), { message: 'This provider has no such effort level.' });
  assert.equal((await keys.tune({ effort: 'default' })).effort, 'default');
  assert.equal((await keys.resolve(id)).effort, undefined);
});
