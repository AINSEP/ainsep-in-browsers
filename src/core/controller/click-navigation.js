import { safeUrl } from '../urls.js';

// Link clicks can return before the next page commits. A short window catches normal commits without delaying other clicks.
const clickCommitWindowMs = 500;
// These actions can commit a document or open a child tab. Text and form-field writes cannot.
const receiptActions = new Set(['click', 'press']);

export function watchClickNavigation({ clickNavigations, setTimer, clearTimer }, { tabId, action }, signal) {
  if (!receiptActions.has(action)) return undefined;
  const { promise: result, resolve } = Promise.withResolvers();
  let timer;
  let finished = false;
  const abort = () => close();
  function close(outcome) {
    if (finished) return;
    finished = true;
    clickNavigations.delete(tabId);
    clearTimer(timer);
    signal?.removeEventListener('abort', abort);
    resolve(outcome);
  }
  clickNavigations.set(tabId, close);
  signal?.addEventListener('abort', abort, { once: true });
  return {
    close,
    wait() {
      // Start the short grace period after dispatch so script scheduling does not consume it.
      if (!finished) timer = setTimer(() => close(), clickCommitWindowMs);
      return result;
    },
  };
}

export function noticeClickNavigation(clickNavigations, tabId, url) {
  const destination = safeUrl(url);
  if (destination) clickNavigations.get(tabId)?.({ url: destination });
}

export function noticePopupOpened(clickNavigations, openerTabId, tabId) {
  clickNavigations.get(openerTabId)?.({ childTabId: tabId });
}

export async function clickReceipt(result, navigation) {
  if (!navigation || result.requiresDialog || result.dispatched === false) return result;
  const outcome = await navigation.wait();
  if (!outcome) return result;
  if (outcome.childTabId) {
    return {
      ...result,
      dispatched: true,
      childTabId: outcome.childTabId,
      observed: 'The page opened a child tab. Use browser_tab with adopt_popup to share it.',
    };
  }
  return {
    ...result,
    dispatched: true,
    navigated: true,
    url: outcome.url,
    observed: 'Navigation committed after the action.',
  };
}
