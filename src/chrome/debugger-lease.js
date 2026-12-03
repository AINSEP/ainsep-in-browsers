const leasesByApi = new WeakMap();

export async function acquireDebugger(api, { tabId, signal, beforeAbort }) {
  signal?.throwIfAborted();
  let leases = leasesByApi.get(api);
  if (!leases) {
    leases = new Set();
    leasesByApi.set(api, leases);
  }
  if (leases.has(tabId)) throw new Error('Finish the current Chrome debugger activity on this tab first.');
  const target = { tabId };
  let closing;
  async function detach() {
    if (signal?.aborted && beforeAbort) {
      let timeout;
      try {
        await Promise.race([
          Promise.resolve().then(() => beforeAbort({ target })),
          new Promise((resolve) => { timeout = setTimeout(resolve, 500); }),
        ]);
      } catch {} finally { clearTimeout(timeout); }
    }
    await api.debugger.detach(target).catch(() => {});
  }
  const close = () => {
    signal?.removeEventListener('abort', abort);
    return closing ??= detach().finally(() => leases.delete(tabId));
  };
  const abort = () => { void close(); };
  const send = (method, params) => {
    signal?.throwIfAborted();
    if (closing) throw new Error('The Chrome debugger session ended.');
    return api.debugger.sendCommand(target, method, params);
  };
  leases.add(tabId);
  try {
    await api.debugger.attach(target, '1.3');
  } catch (error) {
    leases.delete(tabId);
    throw error;
  }
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }
  signal?.addEventListener('abort', abort, { once: true });
  return { target, send, close };
}

export async function withDebugger(api, scope, perform) {
  const session = await acquireDebugger(api, scope);
  try { return await perform(session); } finally { await session.close(); }
}
