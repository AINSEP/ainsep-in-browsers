import { pause } from './key-presses.js';

/** The receipt for a hold that ended early because the page did, for example when completing the hold opens a page. */
export const pageLeftWhileHeld = {
  dispatched: true,
  observed:
    'The page changed while the button was held down, so the hold ended there. Check the page for its resulting state.',
};

/**
 * Keeps a pressed button down for a set time. Returns false when the page went away first, and throws when the caller
 * cancelled. The caller of this function releases the button in every case.
 */
export async function keepPressed(
  holdMs,
  /** @type {{signal?: AbortSignal, cancelSignal?: AbortSignal}} */ { signal, cancelSignal },
) {
  try {
    await pause(holdMs, signal);
    return true;
  } catch (error) {
    if (cancelSignal?.aborted) throw error;
    return false;
  }
}
