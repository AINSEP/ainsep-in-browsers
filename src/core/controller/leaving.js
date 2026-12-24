import { documentScope } from './scopes.js';

// The page's own handlers run before the prompt opens. A later prompt still blocks the next tool call.
const promptWaitMs = 1000;
const leavePrompt = Object.freeze({
  dispatched: 'queued',
  requiresDialog: true,
  observed:
    'The browser is asking whether to leave this page, because changes may not be saved. Use browser_dialog to accept and leave, or dismiss and stay.',
});

/**
 * Runs a navigation or close, and returns a receipt when the page's leave prompt holds it up.
 * @typedef {{ tabId: number, leave: () => Promise<unknown> }} Departure
 */
export async function leavePage(context, owner, /** @type {Departure} */ { tabId, leave }) {
  const opening = await watchLeavePrompt(context, owner, tabId);
  if (!opening) {
    await leave();
    return undefined;
  }
  try {
    const prompted = opening.result.then(() => leavePrompt);
    // Closing a tab answers only after the prompt does, while a navigation is accepted before the prompt opens.
    const left = leave().then(() => promptWindow(context, opening));
    return await Promise.race([prompted, left]);
  } catch (error) {
    void context.dialogs.stop(tabId);
    throw error;
  } finally {
    opening.close();
  }
}

async function watchLeavePrompt(context, owner, tabId) {
  const { dialogs } = context;
  if (!dialogs) return undefined;
  try {
    await dialogs.watchLeaving(await documentScope(context, owner, tabId));
  } catch {
    // A page that is loading, frozen or already being debugged can still be left, without a prompt to answer.
  }
  return dialogs.opening(tabId);
}

async function promptWindow({ setTimer, clearTimer }, { ended }) {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimer(resolve, promptWaitMs);
  await Promise.race([ended, promise]);
  clearTimer(timer);
  return undefined;
}
