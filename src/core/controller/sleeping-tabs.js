import { forgetLoadFailure } from './load-failures.js';
import { tabChanged } from './sessions.js';

// Long enough for a slow page. A page that never finishes loading is used as it is after this.
const wakeWindowMs = 10_000;
// Several lookups per second notice the load quickly without flooding the tabs API.
const wakePollMs = 125;
// These calls replace or close the page, or never look at it.
const pagelessTools = new Set(['browser_navigate', 'browser_tab', 'browser_download']);
const pageReloaded =
  'The browser had unloaded this page to save memory, so AINSEP loaded it again. Element references from before no longer work, and unsaved input may be gone.';

/**
 * Loads the page again when the browser unloaded it, then runs the tool on it.
 * Every reply that follows a reload says so, because the agent still holds references to the old page.
 */
export async function withAwakePage(context, owner, { request, run }) {
  const tab = await sleepingTab(context, owner, request);
  if (!tab) return run();
  const receipt = await wakeTab(context, tab, request.signal);
  try {
    return { ...(await run()), ...receipt };
  } catch (error) {
    error.message = `${receipt.pageReloaded} ${error.message}`;
    throw error;
  }
}

async function sleepingTab({ browser, tabs, paused }, owner, { name, input }) {
  const { tabId, direction } = input;
  if (pagelessTools.has(name) || direction === 'reload') return undefined;
  if (paused || tabs.get(tabId)?.owner !== owner) return undefined;
  // The tool itself reports a tab that is no longer there.
  const tab = await browser.tab(tabId).catch(() => undefined);
  return tab?.discarded ? tab : undefined;
}

export async function wakeTab(context, { id }, signal) {
  signal?.throwIfAborted();
  const state = context.tabs.get(id);
  tabChanged(context, id, { status: 'loading' });
  forgetLoadFailure(context, id);
  await context.browser.reload(id);
  await loaded(context, id, { state, signal });
  return { pageReloaded };
}

async function loaded(context, tabId, { state, signal }) {
  const { now, setTimer, tabs } = context;
  const until = now() + wakeWindowMs;
  let previous;
  // Firefox can restore the page and then reload it, so the same document has to be there twice in a row.
  while (now() < until && tabs.get(tabId) === state) {
    const current = await loadedDocument(context, tabId);
    if (current && current === previous) return;
    previous = current;
    await new Promise((resolve) => setTimer(resolve, wakePollMs));
    signal?.throwIfAborted();
  }
}

async function loadedDocument({ browser }, tabId) {
  const tab = await browser.tab(tabId);
  if (tab.discarded || tab.status !== 'complete') return undefined;
  const frames = await browser.frames(tabId);
  return frames?.find(({ frameId }) => frameId === 0)?.documentId;
}
