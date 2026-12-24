import { BrowserToolError, toolFailures } from '../../protocol/errors.js';

// These tools work without a readable page, so their own errors say more than the failed load does.
const pageFreeTools = new Set([
  'browser_navigate',
  'browser_history',
  'browser_tab',
  'browser_resize',
  'browser_download',
]);

export function pageLoadFailed({ loadFailures }, { tabId, documentId, reason }) {
  loadFailures.set(tabId, { documentId, reason });
}

// A new navigation makes the failure stale, even while the old error page is still in the tab.
export function forgetLoadFailure({ loadFailures }, tabId) {
  loadFailures.delete(tabId);
}

async function currentFailure({ loadFailures, browser }, tabId) {
  const failure = loadFailures.get(tabId);
  if (!failure) return undefined;
  const frames = await browser.frames(tabId);
  const shown = frames?.some(({ frameId, documentId }) => frameId === 0 && documentId === failure.documentId);
  if (!shown) return undefined;
  return new BrowserToolError(
    `The page could not be loaded (${failure.reason}). Check the address, or try again with browser_history reload.`,
    toolFailures.navigation,
  );
}

export async function assertPageLoaded(context, tabId) {
  const failure = await currentFailure(context, tabId);
  if (failure) throw failure;
}

// Browsers word a refused error page as a permission or frame problem, which hides why the tool failed.
export async function explainPageError(context, { name, input, signal }, error) {
  const { tabs, paused } = context;
  const { tabId, downloadId } = input;
  if (signal?.aborted || paused || !tabs.has(tabId)) return error;
  if (pageFreeTools.has(name) || downloadId !== undefined) return error;
  try {
    return (await currentFailure(context, tabId)) ?? error;
  } catch {
    // The tab can close during the lookup.
    return error;
  }
}
