const sessionsByApi = new WeakMap();
const detachBound = new WeakSet();
const busyMessage = 'Finish the current Chrome debugger activity on this tab first.';
const endedMessage = 'The Chrome debugger session ended.';
// Longer than the 500 ms cleanup limit, so a cancelled operation can still report what Chrome received.
const cancelledReplyMs = 1000;

export function bindDebuggerDetach(api) {
  if (detachBound.has(api)) return;
  api.debugger.onDetach.addListener(({ tabId, sessionId }) => {
    if (!sessionId) sessionsByApi.get(api)?.get(tabId)?.end();
  });
  detachBound.add(api);
}

function createSession(api, sessions, tabId) {
  const target = { tabId };
  const leases = new Map();
  const standalone = !detachBound.has(api);
  const session = { target, leases, ended: false, detaching: false, end };
  function forget() {
    if (standalone) api.debugger.onDetach?.removeListener(onDetach);
    if (sessions.get(tabId) === session) sessions.delete(tabId);
  }
  function end() {
    session.ended = true;
    if (!session.detaching) forget();
    for (const lease of leases.values()) lease.end();
  }
  function onDetach(source) {
    if (source.tabId === tabId && !source.sessionId) end();
  }
  async function detach() {
    if (session.ended || session.detaching) return;
    session.detaching = true;
    try {
      await session.ready;
      if (!session.ended) await api.debugger.detach(target);
    } catch {
      // The attach may have failed or Chrome may already have detached.
    } finally {
      end();
      forget();
    }
  }
  sessions.set(tabId, session);
  if (standalone) api.debugger.onDetach?.addListener(onDetach);
  session.ready = Promise.resolve()
    .then(() => api.debugger.attach(target, '1.3'))
    .catch((error) => {
      end();
      throw error;
    });
  session.detach = detach;
  return session;
}

// Non-exclusive kinds share one attached session, one lease of each kind at a time, while another lease is live.
function canJoin({ leases, ended, detaching }, kind) {
  if (ended || detaching || kind === 'exclusive' || leases.has(kind) || leases.has('exclusive')) return false;
  return [...leases.values()].some((lease) => lease.isActive());
}

async function runCleanup(api, session, cleanup) {
  let timeout;
  let cleaning = true;
  const send = (method, params) => {
    if (!cleaning || session.ended) throw new Error(endedMessage);
    return api.debugger.sendCommand(session.target, method, params);
  };
  try {
    await Promise.race([
      Promise.resolve().then(() =>
        cleanup({
          send,
          shared: [...session.leases.values()].some((lease) => lease.isActive()),
          hasActiveLease: (kind) => session.leases.get(kind)?.isActive(),
        }),
      ),
      new Promise((resolve) => {
        timeout = setTimeout(resolve, 500);
      }),
    ]);
  } catch {
    // Cleanup may fail if the debugger or original document has gone away.
  } finally {
    cleaning = false;
    clearTimeout(timeout);
  }
}

function createLease(api, session, { kind, signal, cleanup, onClose }) {
  const { target, leases } = session;
  let closed = false;
  let closing;
  let acquired = false;
  function end() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', abort);
    onClose?.();
  }
  function close() {
    closing ??= Promise.resolve().then(release);
    end();
    return closing;
  }
  function abort() {
    void close();
  }
  async function release() {
    if (cleanup && acquired && !session.ended) await runCleanup(api, session, cleanup);
    leases.delete(kind);
    if (leases.size === 0) await session.detach();
  }
  function check() {
    signal?.throwIfAborted();
    if (closed || session.ended) throw new Error(endedMessage);
  }
  function send(method, params, sessionId = undefined) {
    check();
    return api.debugger.sendCommand(sessionId ? { ...target, sessionId } : target, method, params);
  }
  async function open() {
    try {
      await session.ready;
      check();
      acquired = true;
      const hasActiveLease = (kind) => leases.get(kind)?.isActive();
      return { send, check, close, hasActiveLease };
    } catch (error) {
      await close();
      throw error;
    }
  }
  const lease = { end, open, isActive: () => !closed };
  leases.set(kind, lease);
  signal?.addEventListener('abort', abort, { once: true });
  return lease;
}

/**
 * @typedef {object} DebuggerScope
 * @property {number} tabId
 * @property {'exclusive' | 'operation' | 'watch' | 'log' | 'recording'} [kind]
 * @property {AbortSignal} [signal]
 * @property {(lease: { send: (method: string, params?: object) => Promise<unknown>, shared: boolean, hasActiveLease: (kind: string) => boolean }) => void | Promise<unknown>} [cleanup]
 * @property {() => void} [onClose]
 */

export async function acquireDebugger(api, /** @type {DebuggerScope} */ { tabId, kind = 'exclusive', signal, cleanup, onClose }) {
  signal?.throwIfAborted();
  let sessions = sessionsByApi.get(api);
  if (!sessions) {
    sessions = new Map();
    sessionsByApi.set(api, sessions);
  }
  const current = sessions.get(tabId);
  if (current && !canJoin(current, kind)) throw new Error(busyMessage);
  const session = current ?? createSession(api, sessions, tabId);
  return createLease(api, session, { kind, signal, cleanup, onClose }).open();
}

// Chrome may never answer a command, for example a script that awaits a promise which never settles. Detaching
// rejects that command, but another lease can keep the debugger attached, so a cancelled operation stops waiting.
async function untilCancelled(work, signal) {
  const abandoned = Promise.withResolvers();
  let timer;
  const abort = () => {
    timer = setTimeout(() => abandoned.reject(signal.reason), cancelledReplyMs);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([work, abandoned.promise]);
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

export async function withDebugger(api, scope, perform) {
  const session = await acquireDebugger(api, scope);
  try {
    return await untilCancelled(perform(session), scope.signal);
  } finally {
    await session.close();
  }
}
