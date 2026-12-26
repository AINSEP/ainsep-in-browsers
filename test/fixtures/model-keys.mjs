import { createModelKeys } from '../../src/core/model-keys.js';

function memoryArea(values = {}) {
  return {
    values,
    // Storage returns copies, so a caller cannot change what it saved.
    get: async (key) => (key in values ? { [key]: structuredClone(values[key]) } : {}),
    set: async (patch) => void Object.assign(values, structuredClone(patch)),
  };
}

export function fakeSecrets({ online = true } = {}) {
  const items = new Map();
  // `unconfirmed` stores the item and still reports a failure.
  const state = { online, broken: false, unconfirmed: false };
  const operations = {
    set: (key, value) => {
      items.set(key, value);
      if (state.unconfirmed) throw new Error('The companion cannot store keys.');
    },
    get: (key) => items.get(key),
    delete: (key) => void items.delete(key),
  };
  return {
    items,
    state,
    available: () => state.online,
    request: async (op, key, value) => {
      if (!state.online || state.broken) throw new Error('The companion cannot store keys.');
      return operations[op](key, value);
    },
  };
}

export const sampleEntry = {
  name: 'Work',
  provider: 'anthropic',
  endpoint: '',
  model: 'sample-model',
  key: 'sample-secret',
};

export function keyStore({ trusted = memoryArea(), session = memoryArea(), secrets = fakeSecrets(), onChange } = {}) {
  let count = 0;
  const keys = createModelKeys({ storage: { trusted, session } }, { secrets, newId: () => `key-${++count}`, onChange });
  return { keys, trusted, session, secrets };
}
