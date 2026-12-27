const unsentInput = { keyboard: 'the key was sent', text: 'the text was sent' };

export function validPoint(point) {
  return point && [point.x, point.y].every((value) => Number.isFinite(value) && value >= 0);
}

export function inputGuard(signal, check) {
  return async function guard() {
    signal?.throwIfAborted();
    await check();
    signal?.throwIfAborted();
  };
}

export function dialogBeforeInput(input) {
  const unsent = unsentInput[input] ?? 'any pointer input was sent';
  return new Error(`A JavaScript dialog opened before ${unsent}. Handle it before continuing.`);
}

/**
 * @typedef {Awaited<ReturnType<typeof import('./debugger-lease.js').acquireDebugger>>} DebuggerSession
 * @typedef {{result: Promise<unknown>, close: () => void}} DialogOpening
 * @typedef {object} InputRaceOptions
 * @property {DialogOpening} [opening]
 * @property {'keyboard' | 'pointer' | 'text'} input
 * @property {(session: Pick<DebuggerSession, 'send'>) => void} [beforeClose]
 */

export function raceNativeInput(
  { send, close },
  perform,
  /** @type {InputRaceOptions} */ { opening, input, beforeClose },
) {
  if (!opening) return perform(send, send);
  let committedSent = false;
  function sendApproved(method, params) {
    const reply = send(method, params);
    committedSent = true;
    return reply;
  }
  const dialog = opening.result.then(() => {
    beforeClose?.({ send });
    void close();
    if (!committedSent) throw dialogBeforeInput(input);
    return {
      dispatched: 'queued',
      requiresDialog: true,
      observed: `A JavaScript dialog opened during ${input} input. Handle it before continuing.`,
    };
  });
  return Promise.race([perform(send, sendApproved), dialog]);
}
