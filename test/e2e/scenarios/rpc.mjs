import { once } from 'node:events';

function settle(pending, id, answer) {
  const call = pending.get(id);
  if (!call) return;
  pending.delete(id);
  clearTimeout(call.timer);
  if (answer.error) call.reject(new Error(answer.error));
  else call.resolve(answer.result);
}

export function createRpc(write, { signal, timeout }) {
  let sequence = 0;
  let closed;
  const pending = new Map();

  function close(message) {
    closed ??= message;
    for (const id of pending.keys()) settle(pending, id, { error: message });
  }

  signal.addEventListener('abort', () => close(signal.reason.message), { once: true });

  function send(method, params, envelope = {}) {
    signal.throwIfAborted();
    if (closed) throw new Error(closed);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => settle(pending, id, { error: `Timed out waiting for ${method}.` }), timeout);
      pending.set(id, { timer, resolve, reject, progressToken: params?._meta?.progressToken });
      try {
        write({ id, method, params, ...envelope });
      } catch (error) {
        settle(pending, id, { error: error.message });
      }
    });
  }

  function progress(token) {
    if (token === undefined) return;
    for (const call of pending.values()) {
      if (call.progressToken === token) call.timer.refresh();
    }
  }

  return { send, close, progress, receive: (id, answer) => settle(pending, id, answer) };
}

export async function openBrowserRpc(address, runtime, onEvent) {
  runtime.signal.throwIfAborted();
  const socket = new WebSocket(address);
  runtime.defer(() => socket.close());
  // Use the same deadline for opening the socket and for a browser protocol response.
  const timeout = 25_000;
  const opening = AbortSignal.any([runtime.signal, AbortSignal.timeout(timeout)]);
  await once(socket, 'open', { signal: opening }).catch((error) => {
    throw new Error(`Could not open the browser debugging connection: ${error.cause?.message ?? error.message}`);
  });
  // Bound individual protocol commands so a lost response has a method-specific error.
  const rpc = createRpc((message) => socket.send(JSON.stringify(message)), { signal: runtime.signal, timeout });
  const events = new Map();
  socket.addEventListener('close', () => rpc.close('The browser debugging connection closed.'));
  socket.addEventListener('error', () => rpc.close('The browser debugging connection failed.'));
  socket.addEventListener('message', ({ data }) => {
    try {
      const event = JSON.parse(data);
      const { id, result, error, message, method, params } = event;
      events.get(method)?.(params);
      if (method) onEvent?.(event);
      rpc.receive(id, { result, error: message || error?.message || error });
    } catch (error) {
      rpc.close(`Invalid browser protocol message: ${error.message}`);
    }
  });
  return Object.assign(rpc.send, { on: (method, listener) => events.set(method, listener) });
}
