import { createWebExtensionBrowser } from './browser.js';
import { createChannels } from './channels.js';
import { createEvents } from './events.js';

function storageArea(getArea) {
  return {
    get: (key) => getArea().get(key),
    set: (items) => getArea().set(items),
  };
}

/** @param {import('./channels.js').ChannelOptions & Parameters<typeof createWebExtensionBrowser>[1]} [options] */
export function createWebExtensionPorts(api, options = {}) {
  const { nativeChannel, panelChannel, onPanelConnect } = createChannels(api.runtime, options);
  return {
    browser: createWebExtensionBrowser(api, options),
    nativeChannel,
    panelChannel,
    events: createEvents(api, onPanelConnect),
    storage: {
      local: storageArea(() => api.storage.local),
      session: storageArea(() => api.storage.session),
    },
    alarms: {
      create: (name, schedule) => api.alarms.create(name, schedule),
      clear: (name) => api.alarms.clear(name),
      get: (name) => api.alarms.get(name),
    },
    permissions: {
      request: (request) => api.permissions.request(request),
    },
    notifications: {
      async show(title, message) {
        if (await api.permissions.contains({ permissions: ['notifications'] })) {
          const iconUrl = api.runtime.getURL('core/icons/128.png');
          await api.notifications.create({ type: 'basic', title, message, iconUrl });
        }
      },
    },
    ui: {
      currentWindow: () => api.windows.getCurrent(),
      setBadge: (tabId, text) => api.action.setBadgeText({ tabId, text }),
      setBadgeColor: (tabId, color) => api.action.setBadgeBackgroundColor({ tabId, color }),
    },
  };
}
