// Calls for one tab run one at a time, in the order they arrive. The map holds the queue of each busy tab.

/** Joins a tab's queue. `previous` is set when the call must wait for its turn. */
export function claimTurn(busy, tabId) {
  const queue = busy.get(tabId) ?? { size: 0, last: undefined };
  busy.set(tabId, queue);
  const previous = queue.size++ ? queue.last : undefined;
  const turn = Promise.withResolvers();
  // Waiting for the earlier turns too keeps the order when a queued call is cancelled.
  queue.last = Promise.all([previous, turn.promise]);
  function release() {
    turn.resolve(undefined);
    if (!--queue.size) busy.delete(tabId);
  }
  return { previous, release };
}

/** Waits for the earlier calls. The caller releases its turn whether or not the wait succeeds. */
export async function untilTurn({ previous }, signal) {
  const aborted = Promise.withResolvers();
  const cancel = () => aborted.reject(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    await Promise.race([previous, aborted.promise]);
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
