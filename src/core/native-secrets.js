// Longer than the companion's own command limit, because unlocking a Keychain waits for the user.
const replyTimeoutMs = 60_000;
const unavailable = 'The companion cannot store keys.';

function settle(pending, id, clearTimer) {
  const request = pending.get(id);
  pending.delete(id);
  if (request) clearTimer(request.timer);
  return request;
}

/** Requests to the key storage that the companion offers over its native connection. */
export function createNativeSecrets(
  isConnected,
  /** @type {{ setTimeout?: typeof setTimeout, clearTimeout?: typeof clearTimeout }} */ options = {},
) {
  const { setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = options;
  const pending = new Map();
  let channel;
  let sequence = 0;

  const available = () => Boolean(channel) && isConnected();

  function request(op, key, value) {
    if (!available()) return Promise.reject(new Error(unavailable));
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      const expire = () => settle(pending, id, clearTimer)?.reject(new Error(unavailable));
      pending.set(id, { resolve, reject, timer: setTimer(expire, replyTimeoutMs) });
      channel.post({ type: 'secret', id, op, key, ...(value !== undefined && { value }) });
    });
  }

  function receive({ id, ok, value }) {
    const waiting = settle(pending, id, clearTimer);
    if (ok) waiting?.resolve(value);
    else waiting?.reject(new Error(unavailable));
  }

  // Only a companion that announces key storage in its greeting can receive a key.
  function attach(next, supported) {
    channel = supported ? next : undefined;
  }

  function detach() {
    channel = undefined;
    for (const id of [...pending.keys()]) settle(pending, id, clearTimer).reject(new Error(unavailable));
  }

  return { available, request, receive, attach, detach };
}
