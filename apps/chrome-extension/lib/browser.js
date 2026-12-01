import { operateOnDocument } from './page.js';
import { openTabCapture } from './capture.js';
import { frameGeometry } from './embedded.js';
import { observeVisualPointer } from './visual-pointer.js';
import { collectDiagnostics } from './diagnostics.js';
import { createLocalExports } from './exports.js';

export function webUrl(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || ['chromewebstore.google.com', 'addons.mozilla.org'].includes(url.hostname)
      || (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore'))) return null;
    return url;
  } catch {
    return null;
  }
}

export function permissionOrigin(url) {
  return `${url.protocol}//${url.hostname}/*`;
}

export function safeUrl(value) {
  const url = webUrl(value);
  return url ? `${url.origin}${url.pathname}`.slice(0, 300) : '';
}

export function createBrowser(api, platform = 'chrome') {
  const openCapture = (target) => openTabCapture(api, target);
  const frames = async (tabId) => {
    const current = await api.webNavigation.getAllFrames({ tabId });
    if (platform === 'chrome') return current;
    return current?.filter((entry) => typeof entry.documentId === 'string')
      .map((entry) => ({ ...entry, documentLifecycle: entry.documentLifecycle ?? 'active' }));
  };
  const { exportPdf, download } = createLocalExports(api, { getFrames: frames, backgroundBlob: platform === 'firefox' });

  async function capture(target) {
    const session = await openCapture(target);
    try { return await session.frame(); } finally { await session.close(); }
  }

  async function inject(tabId, documentId, func, operation) {
    const [entry] = await api.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func, args: [operation] });
    if (!entry?.result || entry.documentId !== documentId) throw new Error('The page changed. Take a fresh snapshot.');
    if (entry.result.error) {
      const error = new Error(entry.result.error);
      error.name = 'PageOperationError';
      throw error;
    }
    return entry.result;
  }

  return {
    tab: (id) => api.tabs.get(id),
    activeTab: async (windowId) => (
      await api.tabs.query(windowId ? { active: true, windowId } : { active: true, lastFocusedWindow: true })
    )[0],
    hasAccess: (url) => api.permissions.contains({ origins: [permissionOrigin(url)] }),
    download,
    ...(platform === 'chrome' && { capture, openCapture, exportPdf, diagnostics: (scope) => collectDiagnostics(api, scope) }),
    frames,
    navigate: (tabId, url) => api.tabs.update(tabId, { url }),
    openBackgroundTab: (url) => api.tabs.create({ url, active: false }),
    closeTab: (tabId) => api.tabs.remove(tabId),
    run: (tabId, documentId, operation) => inject(tabId, documentId, operateOnDocument, operation),
    frameGeometry: (tabId, documentId, operation) => inject(tabId, documentId, frameGeometry, operation),
    visualPointer: (tabId, documentId, operation) => inject(tabId, documentId, observeVisualPointer, operation),
  };
}

export const createChromeBrowser = (api) => createBrowser(api);
