import { safeUrl, webUrl } from '../urls.js';
import { share } from './sessions.js';

// A slow server can take a long time to send the first page. The tab is shared as soon as that page commits.
const loadWindowMs = 30_000;
// Several lookups per second notice a commit quickly without flooding the tabs API.
const loadPollMs = 125;

// A popup that is still blank after this long was opened blank, and is its own page.
const blankSettleMs = 1_000;

// A new tab is listed as about:blank until its address is in, so wait unless the blank page is what was asked for.
function openedAddress(tab, { destination, settled }) {
  const asked = destination ? destination === 'about:blank' : settled;
  return tab?.url === 'about:blank' && !asked ? null : webUrl(tab?.url);
}

export async function shareLoadedTab(context, owner, { tabId, canShare, destination = undefined }) {
  const { browser, now, setTimer } = context;
  const until = now() + loadWindowMs;
  const settleAt = now() + blankSettleMs;
  try {
    while (now() < until && canShare()) {
      const tab = await browser.tab(tabId);
      if (!canShare()) return undefined;
      const url = openedAddress(tab, { destination, settled: now() >= settleAt });
      const shared = url
        ? await share(context, { tabId, origin: url.origin, owner, panel: owner, opened: true }, canShare)
        : null;
      if (shared !== null) return shared || undefined;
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

// The user may have moved to another window while the agent works, so follow the session's most recent tab.
async function sessionWindow({ browser, tabs }, owner) {
  const ids = [...tabs].filter(([, state]) => state.owner === owner).map(([id]) => id);
  for (const id of ids.reverse()) {
    const tab = await browser.tab(id).catch(() => undefined);
    if (tab) return tab.windowId;
  }
  return undefined;
}

export async function openSite(context, owner, { input: { url: destination }, signal }) {
  const { browser, clients } = context;
  const url = webUrl(destination);
  if (!url) throw new Error('Open a page the browser allows.');
  signal?.throwIfAborted();
  const startedAt = context.stopEpoch;
  const canShare = () => !signal?.aborted && clients.has(owner) && startedAt === context.stopEpoch;
  const windowId = await sessionWindow(context, owner);
  signal?.throwIfAborted();
  const opened = await browser.openBackgroundTab(url.href, windowId);
  const shared = await shareLoadedTab(context, owner, { tabId: opened.id, canShare, destination: url.href });
  if (!shared) return unsharedTabReceipt(opened.id);
  const { tab, grouped } = shared;
  return { tabId: tab.id, url: safeUrl(tab.url), opened: true, shared: true, grouped };
}
