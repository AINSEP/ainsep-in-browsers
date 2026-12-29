import { safeUrl } from '../urls.js';

// Link clicks can return before the next page commits. A short window catches normal commits without delaying other clicks.
const clickCommitWindowMs = 500;
// A control with no known destination usually changes only its own page, so its click waits less for a script to act.
const scriptedCommitWindowMs = 300;

// Only these gestures activate a control. A right-click opens a menu and starts nothing by itself.
const activatingGestures = new Set(['click', 'double', 'middle']);
// Buttons and links react to these keys, and Enter submits a form. Other keys move or edit.
const activatingKeys = new Set(['Enter', 'Space']);

/** Whether an action can make the page navigate, open a tab or start a download. */
/** @param {{action: string, key?: string}} control */
export function activatesControl({ action, key }) {
  return activatingGestures.has(action) || (action === 'press' && activatingKeys.has(key));
}

export function watchClickNavigation({ clickNavigations, setTimer, clearTimer }, control, signal) {
  if (!activatesControl(control)) return undefined;
  const { tabId, role, destination } = control;
  const windowMs = role === 'link' || destination ? clickCommitWindowMs : scriptedCommitWindowMs;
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
      if (!finished) timer = setTimer(() => close(), windowMs);
      return result;
    },
  };
}

export function noticeClickNavigation(clickNavigations, tabId, { url, committed = true }) {
  const destination = safeUrl(url);
  if (destination) clickNavigations.get(tabId)?.({ url: destination, committed });
}

export function noticePopupOpened(clickNavigations, openerTabId, tabId) {
  clickNavigations.get(openerTabId)?.({ childTabId: tabId, openerTabId });
}

export async function clickReceipt(result, navigation, onCommit = undefined) {
  if (!navigation || result.requiresDialog || result.dispatched === false) return result;
  const outcome = await navigation.wait();
  if (!outcome) return result;
  if (outcome.childTabId) {
    return {
      ...result,
      dispatched: true,
      childTabId: outcome.childTabId,
      openerTabId: outcome.openerTabId,
      observed: 'The page opened a child tab. Check browser_tab with list_popups for its share status.',
    };
  }
  if (outcome.committed) onCommit?.();
  return {
    ...result,
    ...(outcome.committed && { dispatched: true }),
    navigated: true,
    url: outcome.url,
    observed: outcome.committed ? 'Navigation committed after the action.' : 'The tab URL changed after the action.',
  };
}
