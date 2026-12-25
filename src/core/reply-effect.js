/** @typedef {(effect: () => void) => void} AfterReply */

// Give the local transport time to forward a receipt without keeping a retired connection around indefinitely.
const forwardingTimeoutMs = 1_000;

export function deferReplyEffect(
  effect,
  { setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = {},
) {
  let pending = true;
  const timer = setTimer(finish, forwardingTimeoutMs);

  function finish() {
    if (!pending) return;
    pending = false;
    clearTimer(timer);
    effect();
  }

  return finish;
}
