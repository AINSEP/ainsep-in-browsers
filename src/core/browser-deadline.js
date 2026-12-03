export async function withBrowserDeadline(
  promise,
  message,
  milliseconds = 3000,
  { setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = {},
) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimer(() => reject(new Error(message)), milliseconds);
    })]);
  } finally {
    clearTimer(timer);
  }
}
