import { forgetLoadFailure } from './load-failures.js';
import { untilLoaded } from './page-load.js';
import { TabReleasedError, tabChanged } from './sessions.js';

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
  // The share can end while the tab is looked up.
  if (!state) throw new TabReleasedError();
  tabChanged(context, id, { status: 'loading' });
  forgetLoadFailure(context, id);
  // Firefox first puts an empty document in the tab and reports it as complete, under the address of the page. Only the
  // start of a load shows that the page itself is on its way.
  const loadsBefore = state.loadsStarted;
  await context.browser.reload(id);
  await untilLoaded(context, id, { state, signal, loadsBefore });
  return { pageReloaded };
}
