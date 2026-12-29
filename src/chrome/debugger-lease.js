import { createDebuggerTargets } from './debugger-targets.js';

const sessionsByApi = new WeakMap();
const detachBound = new WeakSet();
const busyMessage = 'Finish the current Chrome debugger activity on this tab first.';
const endedMessage = 'The Chrome debugger session ended.';
// Chrome refuses every debugger call, including detach, while the page holds a frame of another extension.
const foreignFrame = /chrome-extension:\/\/ URL of different extension/;
const foreignFrameMessage =
  'Another extension has a frame in this page, so Chrome blocks the debugger on this tab. ' +
  'Close that extension’s menu or panel in the page, or turn the extension off for this site, then retry. ' +
  'Snapshots and clicks by ref still work.';
// Chrome keeps one attachment for each extension, so this one is ours. DevTools does not cause it.
const leftoverAttachment = /^Another debugger is already attached/;
// Longer than the 500 ms cleanup limit, so a cancelled operation can still report what Chrome received.
const cancelledReplyMs = 1000;

export function bindDebuggerDetach(api) {
  if (detachBound.has(api)) return;
  api.debugger.onDetach.addListener(({ tabId, sessionId }) => {
    if (!sessionId) sessionsByApi.get(api)?.get(tabId)?.end();
  });
  api.debugger.onEvent?.addListener(({ tabId, sessionId }, method, params) => {
    sessionsByApi.get(api)?.get(tabId)?.targets.receive(sessionId, method, params);
  });
  detachBound.add(api);
}

async function explained(reply) {
  try {
    return await reply;
  } catch (error) {
    throw foreignFrame.test(error?.message) ? new Error(foreignFrameMessage, { cause: error }) : error;
  }
}

async function attach(api, target) {
  try {
    await api.debugger.attach(target, '1.3');
  } catch (error) {
    if (!leftoverAttachment.test(error?.message)) throw error;
    // Chrome refused an earlier detach, so the tab still holds an attachment that no session owns.
    await api.debugger.detach(target);
    await api.debugger.attach(target, '1.3');
  }
}

function bindSessionEvents(api, tabId, { end, targets }) {
  if (detachBound.has(api)) return;
  function onDetach(source) {
    if (source.tabId === tabId && !source.sessionId) end();
  }
  function onEvent(source, method, params) {
    if (source.tabId === tabId) targets.receive(source.sessionId, method, params);
  }
  api.debugger.onDetach?.addListener(onDetach);
  api.debugger.onEvent?.addListener(onEvent);
  return () => {
    api.debugger.onDetach?.removeListener(onDetach);
    api.debugger.onEvent?.removeListener?.(onEvent);
  };
}

function createSession(api, sessions, tabId) {
  const target = { tabId };
  const leases = new Map();
  const targets = createDebuggerTargets((method, params, sessionId) =>
    explained(api.debugger.sendCommand(sessionId ? { ...target, sessionId } : target, method, params)),
  );
  const session = { target, targets, leases, ended: false, detaching: false, end, recovering: undefined, cleanupFailure: undefined };
  const unbind = bindSessionEvents(api, tabId, session);
  function forget() {
    unbind?.();
    if (sessions.get(tabId) === session) sessions.delete(tabId);
  }
  function end() {
    session.ended = true;
    targets.end();
    if (!session.detaching) forget();
    for (const lease of leases.values()) lease.end();
  }
  async function detach() {
    if (session.ended || session.detaching) return;
    session.detaching = true;
    try {
      await session.ready;
      if (!session.ended) await api.debugger.detach(target);
    } catch {
      // The attach may have failed or Chrome may already have detached. If Chrome refused, the next attach recovers.
    } finally {
      end();
      forget();
    }
  }
  sessions.set(tabId, session);
  session.ready = Promise.resolve()
    .then(() => explained(attach(api, target)))
    .catch((error) => {
      end();
      throw error;
    });
  session.detach = detach;
  session.recover = () => recoverSession(api, session, forget);
  return session;
}

function recoverSession(api, session, forget) {
  if (session.ended) return Promise.resolve([]);
  if (session.recovering) return session.recovering;
  session.detaching = true;
  const kinds = [...session.leases.keys()];
  const observers = [...session.leases.values()].flatMap(({ isActive, onRecovered }) =>
    onRecovered && isActive() ? [onRecovered] : [],
  );
  session.recovering = Promise.resolve()
    .then(() => session.leases.get('pointerHold')?.close())
    .then(() => explained(api.debugger.detach(session.target)))
    .then(() => {
      session.end();
      return kinds;
    })
    .finally(() => {
      session.recovering = undefined;
      session.detaching = false;
      if (session.ended) forget();
    })
    .then((kinds) => {
      // A watch can acquire a new transport once the old session is gone. Its startup must not hold up recovery.
      for (const notify of observers) void Promise.resolve().then(notify).catch(() => {});
      return kinds;
    });
  return session.recovering;
}

// Non-exclusive kinds share one attached session, one lease of each kind at a time, while another lease is live.
// Persistent developer features can add a shared developer lease here when a feature needs one.
function canJoin({ leases, ended, detaching }, kind) {
  if (ended || detaching || kind === 'exclusive' || leases.has(kind) || leases.has('exclusive')) return false;
  return [...leases.values()].some((lease) => lease.isActive());
}

async function runCleanup(api, session, { cleanup, releaseResources }) {
  let timeout;
  let cleaning = true;
  const send = (method, params) => {
    if (!cleaning || session.ended) throw new Error(endedMessage);
    return api.debugger.sendCommand(session.target, method, params);
  };
  try {
    await Promise.race([
      Promise.resolve().then(() =>
        cleanup?.({
          send,
          shared: [...session.leases.values()].some((lease) => lease.isActive()),
          hasActiveLease: (kind) => session.leases.get(kind)?.isActive(),
        }),
      ).finally(releaseResources),
      new Promise((resolve) => {
        // A renderer blocked by script or a modal can leave cleanup commands unanswered.
        timeout = setTimeout(resolve, 500);
      }),
    ]);
  } catch {
    // Cleanup may fail if the debugger or original document has gone away.
  } finally {
    cleaning = false;
    clearTimeout(timeout);
    void releaseResources();
  }
}

function leaseResources({ root, watch, settleAttachments }, check) {
  const releases = new Set();
  const listeners = new Set();
  function hold(resource) {
    async function release() {
      try {
        await resource.release();
      } finally {
        releases.delete(release);
      }
    }
    releases.add(release);
    return { ...resource, release };
  }
  function listen(listener) {
    check();
    const unbind = root.listen(listener);
    listeners.add(unbind);
    return () => {
      listeners.delete(unbind);
      unbind();
    };
  }
  const { mainWorld, isolatedWorlds, byId } = root.domains.contextRegistry;
  return {
    stopListening() {
      for (const unbind of listeners) unbind();
      listeners.clear();
    },
    hasResources: () => releases.size > 0,
    releaseResources: () => Promise.allSettled([...releases].map((release) => release())),
    methods: {
      contexts: { mainWorld, isolatedWorlds, byId },
      acquireDomain(name) {
        check();
        return hold(root.domains.hold(name));
      },
      listen,
      async settleTargets() {
        check();
        await settleAttachments();
        check();
      },
      watchTargets(types, visit) {
        check();
        return hold(watch(types, visit));
      },
    },
  };
}

function createLease(api, session, { kind, signal, cleanup, onClose, onRecovered }) {
  const { target, leases } = session;
  const resources = leaseResources(session.targets, check);
  let closed = false;
  let closing;
  let acquired = false;
  function end() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener('abort', close);
    resources.stopListening();
    onClose?.();
  }
  function close() {
    closing ??= Promise.resolve().then(release);
    end();
    return closing;
  }
  async function release() {
    if (acquired && !session.ended && (cleanup || resources.hasResources())) {
      await runCleanup(api, session, { cleanup, releaseResources: resources.releaseResources });
    }
    leases.delete(kind);
    if (leases.size === 0) await session.detach();
  }
  function check() {
    signal?.throwIfAborted();
    if (closed || session.ended) throw new Error(endedMessage);
  }
  function send(method, params, sessionId = undefined) {
    check();
    return explained(api.debugger.sendCommand(sessionId ? { ...target, sessionId } : target, method, params));
  }
  const open = () => openLease(session, { check, close, acquired: () => { acquired = true; } }, {
    ...resources.methods, send, check, close, hasActiveLease: (kind) => leases.get(kind)?.isActive(),
    recover: session.recover, attached: () => !session.ended,
    blockAcquisition: (error) => { session.cleanupFailure = error; },
  });
  const lease = { end, open, close, isActive: () => !closed, onRecovered };
  leases.set(kind, lease);
  signal?.addEventListener('abort', close, { once: true });
  return lease;
}

async function openLease(session, { check, close, acquired }, methods) {
  try {
    await session.ready;
    check();
    acquired();
    return methods;
  } catch (error) {
    await close();
    throw error;
  }
}

/**
 * @typedef {object} DebuggerScope
 * @property {number} tabId
 * @property {'exclusive' | 'operation' | 'watch' | 'log' | 'recording' | 'routes' | 'emulation' | 'trace' | 'webauthn' | 'pointerHold'} [kind]
 * @property {AbortSignal} [signal]
 * @property {(lease: { send: (method: string, params?: object) => Promise<unknown>, shared: boolean, hasActiveLease: (kind: string) => boolean }) => void | Promise<unknown>} [cleanup]
 * @property {() => void} [onClose]
 * @property {() => unknown} [onRecovered] Resume an observer after an internal debugger recovery.
 */

export async function acquireDebugger(api, /** @type {DebuggerScope} */ { tabId, kind = 'exclusive', signal, cleanup, onClose, onRecovered }) {
  signal?.throwIfAborted();
  let sessions = sessionsByApi.get(api);
  if (!sessions) {
    sessions = new Map();
    sessionsByApi.set(api, sessions);
  }
  const current = sessions.get(tabId);
  if (current?.cleanupFailure) throw current.cleanupFailure;
  if (current && !canJoin(current, kind)) throw new Error(busyMessage);
  const session = current ?? createSession(api, sessions, tabId);
  return createLease(api, session, { kind, signal, cleanup, onClose, onRecovered }).open();
}

// Chrome may never answer a command, for example a script that awaits a promise which never settles. Detaching
// rejects that command, but another lease can keep the debugger attached, so a cancelled operation stops waiting.
export async function untilCancelled(work, signal) {
  const abandoned = Promise.withResolvers();
  let timer;
  const abort = () => {
    timer = setTimeout(() => abandoned.reject(signal.reason), cancelledReplyMs);
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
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
