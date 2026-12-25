import assert from 'node:assert/strict';
import test from 'node:test';
import { createNotifications } from '../../../src/webext/notifications.js';

test('permission resolves the browser permission level or returns undefined when unsupported', async () => {
  const local = { get: async () => ({}) };
  const granted = createNotifications({ notifications: { getPermissionLevel: async () => 'granted' } }, local);
  const missingMethod = createNotifications({ notifications: {} }, local);
  const missingApi = createNotifications({}, local);

  assert.equal(await granted.permission(), 'granted');
  assert.equal(await missingMethod.permission(), undefined);
  assert.equal(await missingApi.permission(), undefined);
});
