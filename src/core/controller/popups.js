import { safeUrl } from '../urls.js';
import { noticePopupOpened } from './click-navigation.js';
import { forgetLoadFailure } from './load-failures.js';
import { getShared, replaceShare, TabReleasedError } from './sessions.js';
import { shareLoadedTab } from './sites.js';

export function popupOpened(context, { openerTabId, tabId }) {
  const opener = context.tabs.get(openerTabId);
  if (!opener) return;
  opener.popups.add(tabId);
  noticePopupOpened(context.clickNavigations, openerTabId, tabId);
}

export function tabClosed(context, tabId, replacement) {
  for (const state of context.tabs.values()) {
    if (state.popups.delete(tabId) && replacement !== undefined) state.popups.add(replacement);
  }
  forgetLoadFailure(context, tabId);
  replaceShare(context, tabId, replacement);
}

export async function popupAction(context, owner, { input, signal }) {
  const { tabId, action, popupTabId } = input;
  const { state } = await getShared(context, owner, tabId);
  const openerIsShared = () => !context.paused && context.tabs.get(tabId) === state;
  const assertOpener = () => {
    signal?.throwIfAborted();
    if (!openerIsShared()) throw new TabReleasedError();
  };
  assertOpener();
  if (action === 'list_popups') {
    const observed = await Promise.all([...state.popups].map((id) => describePopup(context, owner, id)));
    assertOpener();
    const popups = observed.filter((popup) => popup && state.popups.has(popup.tabId));
    return { tabId, popups, untrustedPageContent: true };
  }
  const canShare = () => !signal?.aborted && openerIsShared() && state.popups.has(popupTabId);
  if (!state.popups.has(popupTabId)) throw new Error('This popup was not opened by the shared tab.');
  return adoptPopup(context, owner, { tabId: popupTabId, canShare, assertOpener });
}

async function describePopup({ browser, tabs }, owner, tabId) {
  try {
    const { url, windowId } = await browser.tab(tabId);
    const shared = tabs.get(tabId)?.owner === owner;
    return { tabId, windowId, url: safeUrl(url), shared };
  } catch {
    // A target can close while the browser is assembling the list.
    return undefined;
  }
}

async function adoptPopup(context, owner, { tabId, canShare, assertOpener }) {
  if (context.tabs.get(tabId)?.owner === owner) {
    const { url } = await getShared(context, owner, tabId);
    assertOpener();
    return { tabId, url: safeUrl(url.href), shared: true };
  }
  const shared = await shareLoadedTab(context, owner, { tabId, canShare });
  assertOpener();
  if (!shared) throw new Error('The popup could not be shared. Check that it is open on a web page and try again.');
  return { tabId, url: safeUrl(shared.tab.url), shared: true };
}
