// Long enough for a slow page. A page that never finishes loading is used as it is after this.
const loadWindowMs = 30_000;
// A navigation within a page keeps its document. After this, the old document counts as the new page.
const sameDocumentMs = 1_000;
// Several lookups per second notice the load quickly without flooding the tabs API.
const loadPollMs = 125;

/**
 * @typedef {object} LoadWait
 * @property {any} state
 * @property {AbortSignal} [signal]
 * @property {number} [loadsBefore] What `state.loadsStarted` was before the caller asked for a load. The document in the
 *   tab doesn't count until another load starts.
 */

/** Waits until the page of a shared tab has finished loading, the share ends, or the time is up. */
export async function untilLoaded(context, tabId, /** @type {LoadWait} */ { state, signal, loadsBefore }) {
  const { now, setTimer, tabs } = context;
  const until = now() + loadWindowMs;
  let previous;
  // Firefox can list a provisional document during a process swap, so the same one has to be there twice in a row.
  while (now() < until && tabs.get(tabId) === state) {
    const current = state.loadsStarted === loadsBefore ? undefined : await loadedDocument(context, tabId);
    if (current && current === previous) return;
    previous = current;
    await new Promise((resolve) => setTimer(resolve, loadPollMs));
    signal?.throwIfAborted();
  }
}

/**
 * Notes the page in a tab before a navigation. The returned function waits until the page that follows has loaded. A
 * tab that goes away meanwhile ends the wait, and the next call on it reports why.
 */
export async function beforeNavigation(context, tabId, signal) {
  const state = context.tabs.get(tabId);
  if (!state) return undefined;
  const from = await loadedDocument(context, tabId).catch(() => undefined);
  return async () => {
    try {
      await untilLeft(context, tabId, { from, signal });
      await untilLoaded(context, tabId, { state, signal });
    } catch {
      // The navigation was sent, so its receipt stands.
    }
  };
}

async function untilLeft(context, tabId, { from, signal }) {
  const { now, setTimer } = context;
  const until = now() + sameDocumentMs;
  while (now() < until && (await loadedDocument(context, tabId)) === from) {
    await new Promise((resolve) => setTimer(resolve, loadPollMs));
    signal?.throwIfAborted();
  }
}

async function loadedDocument({ browser }, tabId) {
  const tab = await browser.tab(tabId);
  if (tab.discarded || tab.status !== 'complete') return undefined;
  const frames = await browser.frames(tabId);
  return frames?.find(({ frameId }) => frameId === 0)?.documentId;
}
