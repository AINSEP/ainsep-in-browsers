import assert from 'node:assert/strict';

export async function readSavedWorkflows(panel) {
  const { local, trusted } = await panel.evaluate(`(async () => {
    const api = globalThis.browser ?? globalThis.chrome;
    const { createTrustedArea } = await import(api.runtime.getURL('webext/trusted-area.js'));
    const key = 'ainsepWorkflows';
    return {
      local: (await api.storage.local.get(key))[key],
      trusted: (await createTrustedArea(indexedDB).get(key))[key],
    };
  })()`);
  assert.equal(local, undefined, 'saved workflows are absent from content-script-accessible storage');
  return trusted;
}
