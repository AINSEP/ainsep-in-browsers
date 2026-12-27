import { providerEfforts } from '../protocol/efforts.js';
import { providerUrl } from './providers.js';

// Entry details persist across restarts, out of content scripts' reach. Key values are only ever written to session storage.
const entriesKey = 'ainsepKeys';
const secretsKey = 'ainsepKeySecrets';
// Long enough for a descriptive label that still fits the composer's picker.
const maxNameLength = 60;
const missing = 'That saved key no longer exists.';

async function readData(trusted) {
  const { [entriesKey]: data } = await trusted.get(entriesKey);
  return data ?? { entries: [], orphans: [] };
}

async function readCache(session) {
  const { [secretsKey]: cache } = await session.get(secretsKey);
  return cache ?? {};
}

async function cacheSecret({ session }, id, value) {
  const cache = await readCache(session);
  if (value === undefined) delete cache[id];
  else cache[id] = value;
  await session.set({ [secretsKey]: cache });
}

const destination = ({ provider, endpoint, model }) => `${provider}|${providerUrl(provider, endpoint, model).origin}`;

// The server a key belongs to is stored with the secret too, so a changed entry cannot carry the key elsewhere.
const bind = (entry, key) => `${destination(entry)}|${key}`;

function unbind(entry, secret) {
  const prefix = bind(entry, '');
  if (!secret.startsWith(prefix)) throw new Error('That key was saved for another server. Enter it again.');
  return secret.slice(prefix.length);
}

function describe(input) {
  const { provider, endpoint, model, effort } = input;
  const name = String(input.name ?? '').trim();
  if (!name || name.length > maxNameLength) throw new Error('Enter a name for this key.');
  const entry = {
    name,
    provider,
    endpoint: provider === 'openai' ? String(endpoint ?? '').trim() : '',
    model: String(model ?? '').trim(),
    ...(effort && { effort }),
  };
  providerUrl(provider, entry.endpoint, entry.model);
  if (effort && !providerEfforts[provider].includes(effort)) throw new Error('This provider has no such effort level.');
  return entry;
}

const adopt = (data, id) => {
  data.orphans = data.orphans.filter((other) => other !== id);
};
const orphan = (data, id) => {
  adopt(data, id);
  data.orphans.push(id);
};

// Where the Keychain is out of reach the key stays in session storage, which a restart clears.
async function place(context, { id, data }, value) {
  await cacheSecret(context, id, value);
  const stored = await context.secrets.request('set', id, value).then(
    () => true,
    () => false,
  );
  // A write that reports failure can still land, for example after a slow unlock, so it must be deletable.
  if (stored) adopt(data, id);
  else orphan(data, id);
  return stored ? 'keychain' : 'session';
}

async function keepSecret(context, slot, previous) {
  const cached = (await readCache(context.session))[slot.id];
  if (previous.storage !== 'session' || cached === undefined) return previous.storage;
  return place(context, slot, cached);
}

async function forgetSecret(context, data, previous) {
  // A session key may also have reached the Keychain late, after its failed write was cleaned up.
  if (previous.storage !== 'none') orphan(data, previous.id);
  await cacheSecret(context, previous.id);
}

// A key stays bound to the server it was entered for, so an edit cannot send it elsewhere.
async function secretStorage(context, slot, { entry, previous, value }) {
  const moved = previous && destination(previous) !== destination(entry);
  if (value) return place(context, slot, bind(entry, value));
  if (moved && previous.storage !== 'none')
    throw new Error('Enter the API key again when you change the provider or endpoint.');
  if (previous && previous.storage !== 'none') return keepSecret(context, slot, previous);
  // A local or self-hosted compatible endpoint may need no key.
  if (entry.provider !== 'openai') throw new Error('Enter an API key.');
  return 'none';
}

async function saveEntry(context, input) {
  const data = await readData(context.trusted);
  const previous = data.entries.find(({ id }) => id === input.keyId);
  if (input.keyId && !previous) throw new Error(missing);
  const id = previous?.id ?? context.newId();
  const details = { id, ...describe(input) };
  const value = String(input.key ?? '').trim();
  const storage = await secretStorage(context, { id, data }, { entry: details, previous, value });
  const entry = { ...details, storage };
  if (previous) data.entries[data.entries.indexOf(previous)] = entry;
  else data.entries.push(entry);
  data.defaultId ??= id;
  await context.trusted.set({ [entriesKey]: data });
  return id;
}

// The provider and endpoint stay, so the saved key still belongs to the same server.
async function tuneEntry(context, { keyId, model, effort }) {
  const data = await readData(context.trusted);
  const previous = data.entries.find(({ id }) => id === (keyId ?? data.defaultId));
  if (!previous) throw new Error(missing);
  const { id, storage } = previous;
  const level = effort === 'default' ? '' : (effort ?? previous.effort);
  const entry = { id, ...describe({ ...previous, model: model ?? previous.model, effort: level }), storage };
  data.entries[data.entries.indexOf(previous)] = entry;
  await context.trusted.set({ [entriesKey]: data });
  return { keyId: id, provider: entry.provider, model: entry.model, effort: entry.effort ?? 'default' };
}

async function removeEntry(context, id) {
  const data = await readData(context.trusted);
  const previous = data.entries.find((entry) => entry.id === id);
  if (!previous) return;
  data.entries = data.entries.filter((entry) => entry !== previous);
  if (data.defaultId === id) data.defaultId = data.entries[0]?.id;
  await forgetSecret(context, data, previous);
  await context.trusted.set({ [entriesKey]: data });
}

async function chooseDefault(context, id) {
  const data = await readData(context.trusted);
  if (!data.entries.some((entry) => entry.id === id)) throw new Error(missing);
  data.defaultId = id;
  await context.trusted.set({ [entriesKey]: data });
}

// Deletions wait here while the companion is away, so a removed key cannot stay in the Keychain.
async function purgeOrphans({ trusted, secrets }) {
  const data = await readData(trusted);
  for (const id of [...data.orphans]) {
    const gone = await secrets.request('delete', id).then(
      () => true,
      () => false,
    );
    if (gone) adopt(data, id);
  }
  await trusted.set({ [entriesKey]: data });
}

async function listKeys(context) {
  const { trusted, session, secrets, serial } = context;
  const persistent = secrets.available();
  if (persistent && (await readData(trusted)).orphans.length) await serial(() => purgeOrphans(context));
  const [data, cache] = await Promise.all([readData(trusted), readCache(session)]);
  const ready = ({ id, storage }) => storage === 'none' || id in cache || (storage === 'keychain' && persistent);
  return {
    persistent,
    defaultId: data.defaultId,
    entries: data.entries.map((entry) => ({ ...entry, ready: ready(entry) })),
  };
}

async function storedSecret(context, { id, storage }) {
  const cached = (await readCache(context.session))[id];
  if (cached !== undefined) return cached;
  if (storage !== 'keychain') throw new Error('That key was kept for an earlier browser session only. Enter it again.');
  const value = await context.secrets.request('get', id).catch(() => {
    throw new Error('Connect the companion to use this saved key.');
  });
  if (value === undefined) throw new Error('That saved key was not found. Enter it again.');
  await cacheSecret(context, id, value);
  return value;
}

async function secretFor(context, entry) {
  return entry.storage === 'none' ? '' : unbind(entry, await storedSecret(context, entry));
}

// The only reader of key values. Its result goes to the model request and never to a panel or agent.
async function resolveKey(context, keyId) {
  const data = await readData(context.trusted);
  const entry = data.entries.find(({ id }) => id === (keyId ?? data.defaultId));
  if (!entry) throw new Error('Choose a saved API key.');
  const { id, provider, endpoint, model, effort } = entry;
  return { id, provider, endpoint, model, ...(effort && { effort }), key: await secretFor(context, entry) };
}

function serialQueue() {
  let tail = Promise.resolve();
  return (work) => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };
}

export function createModelKeys({ storage: { trusted, session } }, { secrets, newId, onChange = () => {} }) {
  const serial = serialQueue();
  const context = { trusted, session, secrets, newId, serial };
  const change = (work) =>
    serial(work).then((result) => {
      onChange();
      return result;
    });
  return {
    list: () => listKeys(context),
    save: (input) => change(() => saveEntry(context, input)),
    tune: (input) => change(() => tuneEntry(context, input)),
    remove: (id) => change(() => removeEntry(context, id)),
    setDefault: (id) => change(() => chooseDefault(context, id)),
    resolve: (id) => serial(() => resolveKey(context, id)),
  };
}
