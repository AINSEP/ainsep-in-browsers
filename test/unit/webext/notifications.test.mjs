import assert from 'node:assert/strict';
import test from 'node:test';
import { createNotifications, openAlertSidebar } from '../../../src/webext/notifications.js';

test('permission resolves the browser permission level or returns undefined when unsupported', async () => {
  const local = { get: async () => ({}) };
  const granted = createNotifications({ notifications: { getPermissionLevel: async () => 'granted' } }, local);
  const missingMethod = createNotifications({ notifications: {} }, local);
  const missingApi = createNotifications({}, local);

  assert.equal(await granted.permission(), 'granted');
  assert.equal(await missingMethod.permission(), undefined);
  assert.equal(await missingApi.permission(), undefined);
});

test('alerts focus the requested window and fall back to its sidebar tab when a gesture is unavailable', async (t) => {
  const open = t.mock.fn(async () => {});
  const url = 'extension://fixture/platform/panel.html';
  const api = {
    runtime: { getURL: () => url },
    windows: {
      update: t.mock.fn(async (id) => ({ id })),
      getLastFocused: t.mock.fn(async () => ({ id: 23 })),
    },
    tabs: {
      query: t.mock.fn(async () => []),
      create: t.mock.fn(async () => {}),
      update: t.mock.fn(async () => {}),
    },
  };
  await openAlertSidebar(api, { windowId: 42, open });
  assert.deepEqual(api.windows.update.mock.calls[0].arguments, [42, { focused: true }]);
  assert.deepEqual(open.mock.calls[0].arguments, [42]);
  assert.equal(api.tabs.create.mock.callCount(), 0);
  open.mock.mockImplementation(async () => {
    throw new Error('No user gesture');
  });
  await openAlertSidebar(api, { windowId: 42, open });
  assert.deepEqual(api.tabs.create.mock.calls[0].arguments, [{ windowId: 42, url }]);
  api.windows.update.mock.mockImplementationOnce(async () => {
    throw new Error('Window closed');
  });
  api.tabs.query.mock.mockImplementation(async () => [{ id: 12 }]);
  await openAlertSidebar(api, { windowId: 42, open });
  assert.deepEqual(api.tabs.query.mock.calls.at(-1).arguments, [{ windowId: 23, url }]);
  assert.deepEqual(api.tabs.update.mock.calls[0].arguments, [12, { active: true }]);
  await openAlertSidebar(api, { open });
  assert.equal(api.windows.getLastFocused.mock.callCount(), 2);

  api.windows.create = t.mock.fn(async () => {});
  api.tabs.query.mock.mockImplementation(async () => []);
  api.tabs.create.mock.mockImplementation(async () => {
    throw new Error('Extension pages cannot open in a private window');
  });
  await openAlertSidebar(api, { windowId: 42, open });
  assert.deepEqual(api.windows.create.mock.calls[0].arguments, [{ url }]);
});

test('opening an alert still shows the sidebar when the last browser window closed', async (t) => {
  const url = 'extension://fixture/platform/panel.html';
  const open = t.mock.fn(async () => {});
  const api = {
    runtime: { getURL: () => url },
    windows: {
      update: async () => {
        throw new Error('Window closed');
      },
      getLastFocused: async () => {
        throw new Error('No last focused window');
      },
      create: t.mock.fn(async () => {}),
    },
  };
  await openAlertSidebar(api, { windowId: 42, open });
  assert.deepEqual(api.windows.create.mock.calls[0].arguments, [{ url }]);
  assert.equal(open.mock.callCount(), 0);
});
