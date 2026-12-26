import { documentScope } from './scopes.js';

// The page's own handlers run before the prompt opens. A later prompt still blocks the next tool call.
const promptWaitMs = 1000;
const leavePrompt = Object.freeze({
  dispatched: 'queued',
  requiresDialog: true,
  observed:
    'The browser is asking whether to leave this page, because changes may not be saved. Use browser_dialog to accept and leave, or dismiss and stay.',
});
const departurePending = Object.freeze({
  dispatched: 'queued',
  observed:
    'The browser has not confirmed this action. If it asks whether to leave the page, answer in the tab, then inspect the tab before retrying.',
});

/**
 * Runs a navigation or close, and returns a receipt when the page's leave prompt holds it up.
 * @typedef {{ tabId: number, leave: () => Promise<unknown>, signal?: AbortSignal }} Departure
 */
export async function leavePage(context, owner, /** @type {Departure} */ { tabId, leave, signal }) {
  const opening = await watchLeavePrompt(context, owner, { tabId, signal });
  if (!opening) return await watchDeparture(context, { tabId, leave, signal });
  try {
    const prompted = opening.result.then(() => leavePrompt);
    // Closing a tab answers only after the prompt does, while a navigation is accepted before the prompt opens.
    const left = leave().then(() => promptWindow(context, opening));
    return await Promise.race([prompted, left]);
  } catch (error) {
    void opening.stop?.();
    throw error;
  } finally {
    opening.close();
  }
}

async function watchDeparture({ browser, setTimer, clearTimer }, { tabId, leave, signal }) {
  const departure = browser.watchDeparture?.(tabId);
  if (!departure) {
    await leave();
    return undefined;
  }
  const { promise, resolve, reject } = Promise.withResolvers();
  // This window bounds the receipt, even if the browser keeps its own operation open for the prompt.
  const timer = setTimer(() => resolve(departurePending), promptWaitMs);
  const abort = () => reject(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    void leave().catch(reject);
    return await Promise.race([departure.observed, promise]);
  } finally {
    clearTimer(timer);
    signal?.removeEventListener('abort', abort);
    departure.close();
  }
}

async function watchLeavePrompt(context, owner, { tabId, signal }) {
  const { dialogs } = context;
  if (!dialogs) return undefined;
  let scope, stop;
  try {
    scope = await documentScope(context, owner, tabId);
    stop = await dialogs.watchLeaving({ ...scope, signal });
  } catch {
    // A page that is loading, frozen or already being debugged can still be left, without a prompt to answer.
  }
  if (!scope || scope.pageSignal.aborted) return undefined;
  const opening = dialogs.opening(tabId);
  return opening && { ...opening, stop };
}

async function promptWindow({ setTimer, clearTimer }, { ended }) {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimer(resolve, promptWaitMs);
  await Promise.race([ended, promise]);
  clearTimer(timer);
  return undefined;
}
