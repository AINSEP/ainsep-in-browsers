// Long enough for a slow page. A page that never finishes loading is used as it is after this.
const loadWindowMs = 10_000;
// Several lookups per second notice the load quickly without flooding the tabs API.
const loadPollMs = 125;

/** Waits until the page of a shared tab has finished loading, the share ends, or the time is up. */
export async function untilLoaded(context, tabId, { state, signal }) {
  const { now, setTimer, tabs } = context;
  const until = now() + loadWindowMs;
  let previous;
  // Firefox can restore the page and then reload it, so the same document has to be there twice in a row.
  while (now() < until && tabs.get(tabId) === state) {
    const current = await loadedDocument(context, tabId);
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
