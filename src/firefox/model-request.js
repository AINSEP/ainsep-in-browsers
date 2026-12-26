import { requestModel } from '../core/model-request.js';

// Firefox's event page can idle while fetch has no events. A call to a parent-process
// WebExtension API resets the 30-second idle timer while a model request is outstanding.
const heartbeatMs = 20_000;

/** @returns {import('../core/model-request.js').RequestModel} */
export function createFirefoxModelRequests(runtime, options = {}) {
  const { request = requestModel, setInterval: pulse = setInterval, clearInterval: clear = clearInterval } = options;
  return async (url, init) => {
    const timer = pulse(() => void runtime.getPlatformInfo().catch(() => {}), heartbeatMs);
    try {
      return await request(url, init);
    } finally {
      clear(timer);
    }
  };
}
