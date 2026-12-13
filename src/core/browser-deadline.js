import { BrowserToolError, toolFailures } from '../protocol/errors.js';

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
