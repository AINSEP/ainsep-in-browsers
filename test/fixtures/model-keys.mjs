import { createModelKeys } from '../../src/core/model-keys.js';

export function memoryArea(values = {}) {
  return {
    values,
    // Storage returns copies, so a caller cannot change what it saved.
    get: async (key) => (key in values ? { [key]: structuredClone(values[key]) } : {}),
    set: async (patch) => void Object.assign(values, structuredClone(patch)),
  };
}

export function fakeSecrets({ online = true } = {}) {
  const items = new Map();
  const state = { online, broken: false };
  const operations = {
    set: (key, value) => void items.set(key, value),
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

export function keyStore({ local = memoryArea(), session = memoryArea(), secrets = fakeSecrets(), onChange } = {}) {
  let count = 0;
  const keys = createModelKeys({ storage: { local, session } }, { secrets, newId: () => `key-${++count}`, onChange });
  return { keys, local, session, secrets };
}
