import { createTabActions } from './tabs.js';
import { operateOnDocument } from '../core/page/page.js';
import { frameGeometry } from '../core/page/frame-geometry.js';
import { permissionOrigin } from '../core/urls.js';

export async function injectDocument(api, tabId, { documentId, func, operation }) {
  const [entry] = await api.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func,
    args: [operation],
  });
  if (!entry?.result || entry.documentId !== documentId) throw new Error('The page changed. Take a fresh snapshot.');
  if (entry.result.error) {
    const error = new Error(entry.result.error);
    error.name = 'PageOperationError';
    throw error;
  }
  return entry.result;
}

export function createWebExtensionBrowser(api, { mapFrames = (frames) => frames } = {}) {
  return {
    ...createTabActions(api),
    tab: (id) => api.tabs.get(id),
    activeTab: async (windowId) =>
      (await api.tabs.query(windowId ? { active: true, windowId } : { active: true, lastFocusedWindow: true }))[0],
    hasAccess: (url) => api.permissions.contains({ origins: [permissionOrigin(url)] }),
    frames: async (tabId) => mapFrames(await api.webNavigation.getAllFrames({ tabId })),
    navigate: (tabId, url) => api.tabs.update(tabId, { url }),
    openBackgroundTab: (url) => api.tabs.create({ url, active: false }),
    closeTab: (tabId) => api.tabs.remove(tabId),
    runInPage: (tabId, documentId, operation) =>
      injectDocument(api, tabId, { documentId, func: operateOnDocument, operation }),
    frameGeometry: (tabId, documentId, operation) =>
      injectDocument(api, tabId, { documentId, func: frameGeometry, operation }),
  };
}
