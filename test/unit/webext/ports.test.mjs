import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebExtensionPorts } from '../../../src/webext/ports.js';

test('shared storage, alarm and badge ports forward arguments and results', async (t) => {
  const local = { get: t.mock.fn(async () => ({ setting: 1 })), set: t.mock.fn(async () => {}) };
  const session = { get: t.mock.fn(async () => ({ setting: 2 })), set: t.mock.fn(async () => {}) };
  const schedule = { when: 50 };
  const alarm = { name: 'fixture', scheduledTime: 50 };
  const api = {
    storage: { local, session },
    alarms: {
      create: t.mock.fn(async () => {}),
      get: t.mock.fn(async () => alarm),
      clear: t.mock.fn(async () => true),
    },
    action: { setBadgeText: t.mock.fn(async () => {}), setBadgeBackgroundColor: t.mock.fn(async () => {}) },
  };
  const ports = createWebExtensionPorts(api);
  for (const [name, vendor, setting] of [
    ['local', local, 1],
    ['session', session, 2],
  ]) {
    assert.deepEqual(await ports.storage[name].get('setting'), { setting }, `${name} returns its own value`);
    await ports.storage[name].set({ setting: 3 });
    assert.deepEqual(vendor.get.mock.calls[0].arguments, ['setting'], `${name} receives the key`);
    assert.deepEqual(vendor.set.mock.calls[0].arguments, [{ setting: 3 }], `${name} receives the update`);
  }
  await ports.alarms.create('fixture', schedule);
  assert.equal(await ports.alarms.get('fixture'), alarm, 'an alarm read returns the vendor alarm');
  assert.equal(await ports.alarms.clear('fixture'), true, 'clearing an alarm reports whether it existed');
  assert.deepEqual(api.alarms.create.mock.calls[0].arguments, ['fixture', schedule], 'create forwards the schedule');
  assert.deepEqual(api.alarms.get.mock.calls[0].arguments, ['fixture'], 'get forwards the name');
  assert.deepEqual(api.alarms.clear.mock.calls[0].arguments, ['fixture'], 'clear forwards the name');

  await ports.ui.setBadge(7, 'REC');
  await ports.ui.setBadgeColor(7, '#b83434');
  assert.deepEqual(api.action.setBadgeText.mock.calls[0].arguments, [{ tabId: 7, text: 'REC' }], 'set tab badge text');
  assert.deepEqual(
    api.action.setBadgeBackgroundColor.mock.calls[0].arguments,
    [{ tabId: 7, color: '#b83434' }],
    'set tab badge color',
  );
});

test('the ui port reports the manifest version', () => {
  const ports = createWebExtensionPorts({ runtime: { getManifest: () => ({ version: '1.2.3' }) } });
  assert.equal(ports.ui.version(), '1.2.3');
});
