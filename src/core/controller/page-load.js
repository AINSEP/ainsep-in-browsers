// Long enough for a slow page. A page that never finishes loading is used as it is after this.
const loadWindowMs = 10_000;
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

async function loadedDocument({ browser }, tabId) {
  const tab = await browser.tab(tabId);
  if (tab.discarded || tab.status !== 'complete') return undefined;
  const frames = await browser.frames(tabId);
  return frames?.find(({ frameId }) => frameId === 0)?.documentId;
}
