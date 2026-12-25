import { createSidebarSettings } from '../core/sidebar-settings.js';
import { loadSidebarTranslator, matchSidebarLanguage, sidebarLanguages } from '../core/sidebar-language.js';

/**
 * @param {import('../core/ports.js').StorageArea} local
 * @param {{ languages?: import('../core/sidebar-language.js').SidebarLanguage[], requestCatalogue?: typeof fetch }} [options]
 */
export function createNotifications(api, local, options = {}) {
  const { languages = sidebarLanguages, requestCatalogue } = options;
  const settings = createSidebarSettings({ local }, { languages });
  return {
    allowed: async () => (await settings.read()).desktopAlerts,
    permission: async () => {
      if (!api.notifications?.getPermissionLevel) return undefined;
      return api.notifications.getPermissionLevel();
    },
    async show(title, message, id) {
      const { desktopAlerts, language } = await settings.read();
      if (!desktopAlerts) return false;
      try {
        const locale = language === 'browser' ? api.i18n?.getUILanguage() : language;
        const selected = matchSidebarLanguage(locale, languages);
        const { text } = await loadSidebarTranslator(selected, { request: requestCatalogue });
        const format = (value) =>
          typeof value === 'string' ? value : text(value.key, value.values) + (value.suffix ?? '');
        const options = {
          type: 'basic',
          title: format(title),
          message: format(message),
          iconUrl: api.runtime.getURL('core/icons/128.png'),
        };
        await (id ? api.notifications.create(id, options) : api.notifications.create(options));
        return true;
      } catch {
        // Desktop support and OS settings can prevent delivery independently of the extension.
        return false;
      }
    },
    clear: async (id) => {
      await api.notifications?.clear(id);
    },
  };
}
