// Firefox loads its own error page under the address that failed, and names the reason in that page's real URL.
const firefoxErrorPage = /^about:(?:neterror|certerror)\?/u;

// Chrome reports a cancelled load this way, including for a download or an empty reply. The old page stays in the tab.
const cancelledLoad = 'net::ERR_ABORTED';

/**
 * Reports each main document that is the browser's error page instead of the page that was requested.
 * @param {{webNavigation: any, tabs: any}} api
 * @param {(failure: {tabId: number, documentId: string, reason: string}) => void} listen
 */
export function onPageLoadFailed({ webNavigation, tabs }, listen) {
  const committed = new Map();
  webNavigation.onCommitted.addListener(({ tabId, frameId, documentId }) => {
    if (frameId === 0) committed.set(tabId, documentId);
  });
  tabs.onRemoved.addListener((tabId) => committed.delete(tabId));
  webNavigation.onErrorOccurred.addListener(({ tabId, frameId, documentId, error }) => {
    // Firefox reports numeric codes here, before its error page exists.
    if (frameId !== 0 || !error.startsWith('net::') || error === cancelledLoad) return;
    // Chrome never commits its error page, so a committed document is a real page that broke off while loading.
    if (documentId !== committed.get(tabId)) listen({ tabId, documentId, reason: error });
  });
  webNavigation.onDOMContentLoaded.addListener(({ tabId, frameId, documentId, url }) => {
    if (frameId !== 0 || !firefoxErrorPage.test(url)) return;
    listen({ tabId, documentId, reason: new URL(url).searchParams.get('e') ?? 'unknown error' });
  });
}
