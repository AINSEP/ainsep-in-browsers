import assert from 'node:assert/strict';
import test from 'node:test';
import { createSidebarSettings } from '../../../src/core/sidebar-settings.js';

test('settings default consistently for empty, invalid, and unavailable storage', async () => {
  const expected = { appearance: 'system', language: 'browser', desktopAlerts: true };
  for (const get of [
    async () => ({}),
    async () => undefined,
    async () => {
      throw new Error('Storage failed');
    },
    async () => ({
      ainsepAppearance: 'blue',
      ainsepLanguage: 'fr',
      ainsepDesktopAlerts: 'true',
    }),
  ]) {
    const settings = createSidebarSettings({ local: { get } });
    assert.deepEqual(await settings.read(), expected);
    assert.equal(
      settings.watch(() => {}),
      undefined,
    );
  }
});

test('settings validate changes and write only the keys being updated', async () => {
  const stored = { ainsepLanguage: 'en' };
  const settings = createSidebarSettings({
    local: {
      get: async () => stored,
      set: async (updates) => Object.assign(stored, updates),
    },
  });
  await Promise.all([settings.write({ appearance: 'dark' }), settings.write({ desktopAlerts: false })]);
  assert.deepEqual(await settings.read(), { appearance: 'dark', language: 'en', desktopAlerts: false });
  for (const input of [{ fake: true }, { desktopAlerts: 'off' }, { language: 'pt-BR' }, { appearance: 'auto' }]) {
    await assert.rejects(settings.write(input), /Invalid sidebar setting/);
  }
  assert.deepEqual(stored, { ainsepLanguage: 'en', ainsepAppearance: 'dark', ainsepDesktopAlerts: false });
});
