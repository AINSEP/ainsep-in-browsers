import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { maxTimerDelayMs } from '../protocol/limits.js';

export async function withBrowserDeadline(
  promise,
  message,
  { milliseconds = 3000, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = {},
) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimer(() => reject(new BrowserToolError(message, toolFailures.timeout)), milliseconds);
    })]);
  } finally {
    clearTimer(timer);
  }
}

/** Bounds an operation and tells its unfinished reads to stop when they eventually answer. */
export async function withReadDeadline(context, { deadline, signal, timeout }, run) {
  const alarm = new AbortController();
  const active = signal ? AbortSignal.any([signal, alarm.signal]) : alarm.signal;
  active.throwIfAborted();
  if (deadline <= context.now()) throw timeout;
  const { promise, reject } = Promise.withResolvers();
  const abort = () => reject(active.reason);
  active.addEventListener('abort', abort, { once: true });
  const stop = armReadDeadline(context, deadline, () => alarm.abort(timeout));
  try {
    return await Promise.race([run(active), promise]);
  } finally {
    stop();
    active.removeEventListener('abort', abort);
  }
}

function armReadDeadline({ now, setTimer, clearTimer }, deadline, expire) {
  let timer;
  function arm() {
    const remaining = deadline - now();
    const delay = Math.min(remaining, maxTimerDelayMs);
    timer = setTimer(remaining > maxTimerDelayMs ? arm : expire, delay);
  }
  arm();
  return () => clearTimer(timer);
}

export async function untilPageAbort(promise, signal) {
  if (!signal) return promise;
  const { promise: aborted, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

