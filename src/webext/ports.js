import { compareScreenshotFiles, compareScreenshotView, fitImageFile } from './image-diff.js';
import { createWebExtensionBrowser } from './browser.js';
import { createChannels } from './channels.js';
import { createEvents } from './events.js';
import { createWebPerformance } from './performance.js';
import { createLibrary } from './library.js';
import { createSiteStorage } from './site-storage.js';
import { createNotifications, openAlertSidebar } from './notifications.js';
import { createShareMenu } from './share-menu.js';
import { createTrustedArea } from './trusted-area.js';

function storageArea(getArea, watch) {
  return {
    get: (key) => getArea().get(key),
    set: (items) => getArea().set(items),
    ...(watch && { watch }),
  };
}

function watchLocalStorage(api, listen) {
  const changed = (changes, area) => {
    if (area === 'local') listen(changes);
  };
  api.storage.onChanged.addListener(changed);
  return () => api.storage.onChanged.removeListener(changed);
}

/** @param {import('./channels.js').ChannelOptions & Parameters<typeof createWebExtensionBrowser>[1] & {firefoxContainers?: boolean, indexedDB?: object, openAlertPanel?: (windowId: number) => Promise<void>}} [options] */
export function createWebExtensionPorts(api, options = {}) {
  const { nativeChannel, panelChannel, onPanelConnect } = createChannels(api.runtime, options);
  const local = storageArea(
    () => api.storage.local,
    (listen) => watchLocalStorage(api, listen),
  );
  return {
    captureDiff: { compareFiles: compareScreenshotFiles, compareView: compareScreenshotView, fitFile: fitImageFile },
    browser: createWebExtensionBrowser(api, options),
    siteStorage: createSiteStorage(api, options),
    library: createLibrary(api),
    performance: createWebPerformance(api),
    nativeChannel,
    panelChannel,
    events: createEvents(api, onPanelConnect),
    storage: {
      local: { ...local, remove: (key) => api.storage.local.remove(key) },
      session: storageArea(() => api.storage.session),
      trusted: createTrustedArea(options.indexedDB),
    },
    alarms: {
      create: (name, schedule) => api.alarms.create(name, schedule),
      clear: (name) => api.alarms.clear(name),
      get: (name) => api.alarms.get(name),
    },
    permissions: {
      request: (request) => api.permissions.request(request),
    },
    notifications: createNotifications(api, local),
    shareMenu: createShareMenu(api, local),
    ui: {
      currentWindow: () => api.windows.getCurrent(),
      ...(options.openAlertPanel && {
        openAlertSidebar: (windowId) => openAlertSidebar(api, { windowId, open: options.openAlertPanel }),
      }),
      version: () => api.runtime.getManifest().version,
      setBadge: (tabId, text) => api.action.setBadgeText({ tabId, text }),
      setBadgeColor: (tabId, color) => api.action.setBadgeBackgroundColor({ tabId, color }),
    },
  };
}
