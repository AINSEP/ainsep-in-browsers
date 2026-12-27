import { untilPageAbort, withBrowserDeadline } from '../../core/browser-deadline.js';
import { requestModel } from '../../core/model-request.js';
import { offscreenPage } from './document.js';

const channel = 'ainsep-model-request';
const prefix = channel + ':';
const disconnected = 'The model connection closed before a reply arrived.';
// A pending request has no extension events of its own. A message from the offscreen page resets
// the worker's 30-second idle timer, even while the provider has sent no HTTP headers.
const heartbeatMs = 20_000;

function exchange(port, request) {
  return new Promise((resolve, reject) => {
    port.onDisconnect.addListener(() => reject(new Error(disconnected)));
    port.onMessage.addListener(({ type, data, error }) => {
      if (type !== 'result') return;
      if (error) reject(new Error(error));
      else resolve(data);
    });
    try {
      port.postMessage(request);
    } catch {
      reject(new Error(disconnected));
    }
  });
}

function modelPorts(runtime) {
  const pending = new Map();
  runtime.onConnect.addListener((port) => {
    if (!port.name?.startsWith(prefix) || port.sender?.url !== runtime.getURL(offscreenPage)) return;
    const accept = pending.get(port.name);
    if (!accept) return port.disconnect();
    pending.delete(port.name);
    accept(port);
  });
  return pending;
}

async function askOffscreen(runtime, name) {
  const accepted = await runtime.sendMessage({ type: channel, name }).catch(() => false);
  if (accepted !== true) throw new Error(disconnected);
}

export function createChromeModelRequests(runtime, ensureDocument, { newId = () => crypto.randomUUID() } = {}) {
  const pending = modelPorts(runtime);
  return async (url, { signal, ...init }) => {
    signal.throwIfAborted();
    const name = prefix + newId();
    let disconnect = () => {};
    try {
      await untilPageAbort(ensureDocument(), signal);
      signal.throwIfAborted();
      const connected = Promise.withResolvers();
      pending.set(name, (incoming) => {
        disconnect = () => incoming.disconnect();
        connected.resolve(incoming);
      });
      const setup = Promise.all([askOffscreen(runtime, name), connected.promise]);
      const [, port] = await untilPageAbort(withBrowserDeadline(setup, disconnected), signal);
      signal.throwIfAborted();
      return await untilPageAbort(exchange(port, { url: url.href, init }), signal);
    } finally {
      pending.delete(name);
      disconnect();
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

function serveModelPort(port, options) {
  const abort = new AbortController();
  port.onDisconnect.addListener(() => abort.abort());
  let started = false;
  port.onMessage.addListener((message) => {
    if (started) return;
    started = true;
    void reply(port, message, { ...options, abort });
  });
}

export function listenForModelRequests(runtime, options = {}) {
  const { request = requestModel, setInterval: pulse = setInterval, clearInterval: clear = clearInterval } = options;
  // The offscreen page opens the port. An onConnect listener here would also receive sidebar ports.
  runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== channel || sender.url !== runtime.getURL('platform/background.js')) return;
    const port = runtime.connect({ name: message.name });
    serveModelPort(port, { request, setInterval: pulse, clearInterval: clear });
    respond(true);
  });
}
