import { safeUrl } from '../urls.js';

// Link clicks can return before the next page commits. A short window catches normal commits without delaying other clicks.
const clickCommitWindowMs = 500;

export function watchClickNavigation({ clickNavigations, setTimer, clearTimer }, { tabId, action, role }, signal) {
  if (action !== 'click' || role !== 'link') return undefined;
  const { promise: result, resolve } = Promise.withResolvers();
  let timer;
  let finished = false;
  const abort = () => close();
  function close(url) {
    if (finished) return;
    finished = true;
    clickNavigations.delete(tabId);
    clearTimer(timer);
    signal?.removeEventListener('abort', abort);
    resolve(url);
  }
  clickNavigations.set(tabId, close);
  signal?.addEventListener('abort', abort, { once: true });
  return {
    close,
    wait() {
      // Start the short grace period after dispatch so script scheduling does not consume it.
      if (!finished) timer = setTimer(close, clickCommitWindowMs);
      return result;
    },
  };
}

export function noticeClickNavigation(clickNavigations, tabId, url) {
  const destination = safeUrl(url);
  if (destination) clickNavigations.get(tabId)?.(destination);
}

export async function clickReceipt(result, navigation) {
  if (!navigation || result.requiresDialog || result.dispatched === false) return result;
  const url = await navigation.wait();
  if (!url) return result;
  return { ...result, dispatched: true, navigated: true, url, observed: 'Navigation committed after the click.' };
}
