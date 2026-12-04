import { safeUrl, webUrl } from '../urls.js';
import { share } from './sessions.js';

// Give a new tab time to commit its first page while keeping the open call responsive.
const loadWindowMs = 4500;
// Several lookups per second notice a commit quickly without flooding the tabs API.
const loadPollMs = 125;

export async function shareLoadedTab(context, owner, { tabId, canShare }) {
  const { browser, now, setTimer } = context;
  const until = now() + loadWindowMs;
  try {
    while (now() < until && canShare()) {
      const tab = await browser.tab(tabId);
      if (!canShare()) return undefined;
      const url = webUrl(tab?.url);
      if (url) {
        const shared = await share(context, { tabId, origin: url.origin, owner, panel: owner }, canShare);
        return shared ? tab : undefined;
      }
      await new Promise((resolve) => setTimer(resolve, loadPollMs));
    }
  } catch {
    // Return the opened tab to the caller even if lookup or sharing fails.
    return undefined;
  }
  return undefined;
}

export function unsharedTabReceipt(tabId) {
  return {
    tabId,
    opened: true,
    shared: false,
    observed: 'The browser opened the tab but could not share it. Share the tab directly if access is still needed.',
  };
}

export async function openSite(context, owner, { input: { url: destination }, signal }) {
  const { browser, clients } = context;
  const url = webUrl(destination);
  if (!url) throw new Error('Open an HTTP(S) web page.');
  signal?.throwIfAborted();
  const startedAt = context.stopEpoch;
  const canShare = () => !signal?.aborted && clients.has(owner) && startedAt === context.stopEpoch;
  const opened = await browser.openBackgroundTab(url.href);
  const tab = await shareLoadedTab(context, owner, { tabId: opened.id, canShare });
  if (!tab) return unsharedTabReceipt(opened.id);
  const grouped = await browser.groupTab(tab, owner, clients.get(owner));
  return { tabId: tab.id, url: safeUrl(tab.url), opened: true, shared: true, grouped };
}
