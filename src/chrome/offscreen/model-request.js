import { requestModel } from '../../core/model-request.js';

const channel = 'ainsep-model-request';
const disconnected = 'The model connection closed before a reply arrived.';
// A pending request has no extension events of its own. A message from the offscreen page resets
// the worker's 30-second idle timer, even while the provider has sent no HTTP headers.
const heartbeatMs = 20_000;

function exchange(runtime, signal, request) {
  const port = runtime.connect({ name: channel });
  return new Promise((resolve, reject) => {
    const dispose = () => {
      signal.removeEventListener('abort', abort);
      port.disconnect();
    };
    const abort = () => {
      dispose();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      signal.removeEventListener('abort', abort);
      reject(new Error(disconnected));
    });
    port.onMessage.addListener(({ type, data, error }) => {
      if (type !== 'result') return;
      dispose();
      if (error) reject(new Error(error));
      else resolve(data);
    });
    try {
      port.postMessage(request);
    } catch {
      dispose();
      reject(new Error(disconnected));
    }
  });
}

export function createChromeModelRequests(runtime, ensureDocument) {
  return async (url, { signal, ...init }) => {
    signal.throwIfAborted();
    const stopped = Promise.withResolvers();
    const abort = () => stopped.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      // The offscreen page can wait for headers past the service worker's fetch deadline.
      await Promise.race([ensureDocument(), stopped.promise]);
      signal.throwIfAborted();
      return await exchange(runtime, signal, { url: url.href, init });
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
}

async function reply(port, { url, init }, { request, abort, setInterval, clearInterval }) {
  const heartbeat = setInterval(() => port.postMessage({ type: 'pending' }), heartbeatMs);
  const result = await request(new URL(url), { ...init, signal: abort.signal })
    .then(
      (data) => ({ type: 'result', data }),
      (failure) => ({ type: 'result', error: failure.message }),
    )
    .finally(() => clearInterval(heartbeat));
  if (!abort.signal.aborted) port.postMessage(result);
}

export function listenForModelRequests(runtime, options = {}) {
  const { request = requestModel, setInterval: pulse = setInterval, clearInterval: clear = clearInterval } = options;
  runtime.onConnect.addListener((port) => {
    // A content script can open an extension port but cannot issue model requests.
    if (port.name !== channel || port.sender?.id !== runtime.id || port.sender.tab) return;
    const abort = new AbortController();
    port.onDisconnect.addListener(() => abort.abort());
    let started = false;
    port.onMessage.addListener((message) => {
      if (started) return;
      started = true;
      void reply(port, message, { request, abort, setInterval: pulse, clearInterval: clear });
    });
  });
}
