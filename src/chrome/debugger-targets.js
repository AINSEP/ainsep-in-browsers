import { createDebuggerDomains } from './debugger-domains.js';

const invalidParameters = -32602; // CDP JSON-RPC error for an unsupported command parameter.
const methodNotFound = -32601; // CDP JSON-RPC error for an unavailable command.

/** @param {{ sessionId?: string, parent?: object, info?: { type: string, targetId: string, url?: string } }} [options] */
function createTarget(send, options = {}) {
  const { sessionId, parent, info } = options;
  const listeners = new Set();
  let live = true;
  const serialize = serializeCommands();
  const guarded = (method, params) => {
    if (!live) throw new Error('The Chrome debugger target ended.');
    return send(method, params, sessionId);
  };
  const domains = createDebuggerDomains(guarded);
  function receive(method, params) {
    const previous = domains.contextRegistry.receive(method, params);
    for (const listener of listeners) listener(method, params, previous);
  }
  function listen(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  function end() {
    live = false;
    domains.end();
    listeners.clear();
  }
  return {
    sessionId,
    parent,
    info,
    send: guarded,
    attached: () => live,
    domains,
    receive,
    listen,
    end,
    serialize,
    configured: undefined,
    verified: false,
  };
}

function updateFilter(target, types) {
  const key = types.join(',');
  if (target.configured === key) return;
  if (!key && target.configured === undefined) return;
  return target
    .send('Target.setAutoAttach', {
      autoAttach: Boolean(key),
      flatten: true,
      // A foreign extension frame can block resume and detach. Tab-level webRequest covers startup without pausing.
      waitForDebuggerOnStart: false,
      // Exclude everything following these explicit matches. Chrome's default filter attaches additional target types.
      ...(key && { filter: [...types.map((type) => ({ type })), { exclude: true }] }),
    })
    .then(() => {
      target.configured = key;
    });
}

function subscribe(watcher, target) {
  if (!watcher.types.has(target.info.type) || watcher.children.has(target)) return;
  watcher.children.set(target, watcher.visit(target));
}

async function unsubscribe(watcher, target) {
  const close = watcher.children.get(target);
  watcher.children.delete(target);
  return close?.();
}

function unsupportedAutoAttach(error) {
  // Older Chrome versions can reject the flattened auto-attach command or its filter.
  // Chrome reports protocol errors as either a CDP code or the browser's message.
  return (
    error?.code === invalidParameters ||
    error?.code === methodNotFound ||
    // The extension API can flatten protocol errors into these message strings.
    /invalid parameters|wasn't found|unexpected property/i.test(error?.message)
  );
}

function targetWatches({ root, targets, serialize }) {
  const watchers = new Set();
  let partial = false;
  let unsupported = false;
  const markPartial = () => {
    partial = true;
  };
  const types = () => [...new Set([...watchers].flatMap((watcher) => [...watcher.types]))].sort();
  async function configure() {
    const requested = types();
    if (!unsupported) {
      try {
        await updateFilter(root, requested);
      } catch (error) {
        if (!unsupportedAutoAttach(error)) throw error;
        unsupported = partial = true;
      }
    }
    syncChildren(targets, { types: requested, markPartial });
  }
  function attached(target) {
    for (const watcher of watchers) subscribe(watcher, target);
  }
  function detached(target) {
    void Promise.allSettled([...watchers].map((watcher) => unsubscribe(watcher, target)));
  }
  return {
    watch: (requested, visit) =>
      createWatch({ requested, visit }, { watchers, targets, serialize, configure, partial: () => partial }),
    attached,
    detached,
    types,
    markPartial,
    end: () => watchers.clear(),
  };
}

function createWatch({ requested, visit }, { watchers, targets, serialize, configure, partial }) {
  const watcher = { types: new Set(requested), visit, children: new Map() };
  async function remove() {
    if (!watchers.delete(watcher)) return;
    await Promise.allSettled([...watcher.children.keys()].map((target) => unsubscribe(watcher, target)));
    await configure();
  }
  const ready = serialize(async () => {
    watchers.add(watcher);
    try {
      await configure();
      for (const target of targets.values()) if (target.verified) subscribe(watcher, target);
    } catch (error) {
      await remove();
      throw error;
    }
  });
  let releasing;
  return { ready, release: () => (releasing ??= serialize(remove)), partial };
}

function serializeCommands() {
  let queue = Promise.resolve();
  return (work) => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };
}

async function verifyChild(child) {
  // Chrome before flat debugger sessions can ignore sessionId. Confirm this read reached the child before mutating it.
  const reply = await child.send('Target.getTargetInfo');
  return reply.targetInfo?.targetId === child.info.targetId;
}

function attachChildren({ targets, watches, remove }, send) {
  return async (parent, event) => {
    const { sessionId, targetInfo } = event;
    if (!watches.types().includes(targetInfo?.type) || targets.has(sessionId)) return;
    const child = createTarget(send, { sessionId, parent, info: targetInfo });
    targets.set(sessionId, child);
    try {
      const verified = await verifyChild(child);
      if (targets.get(sessionId) !== child) return;
      if (!verified) {
        watches.markPartial();
        remove(sessionId);
        return;
      }
      child.verified = true;
      watches.attached(child);
      await configureChild(child, watches.types(), watches.markPartial);
    } catch (error) {
      if (unsupportedAutoAttach(error)) watches.markPartial();
      if (targets.get(sessionId) === child) remove(sessionId);
    }
  };
}

export function createDebuggerTargets(send) {
  const root = createTarget(send);
  const targets = new Map([[undefined, root]]);
  const attaching = new Set();
  const watches = targetWatches({ root, targets, serialize: root.serialize });
  const attach = attachChildren({ targets, watches, remove }, send);
  function trackAttachment(target, event) {
    const pending = attach(target, event);
    attaching.add(pending);
    const finished = () => attaching.delete(pending);
    void pending.then(finished, finished);
  }
  // Initial auto-attach events arrive before the command replies. Verification can queue nested attachments.
  async function settleAttachments() {
    while (attaching.size) await Promise.allSettled(attaching);
  }
  function remove(sessionId) {
    const target = targets.get(sessionId);
    targets.delete(sessionId);
    target.end();
    watches.detached(target);
    for (const child of targets.values()) if (child.parent === target) remove(child.sessionId);
  }
  function receive(sessionId, method, params = {}) {
    const target = targets.get(sessionId);
    if (!target) return;
    if (method === 'Target.attachedToTarget') trackAttachment(target, params);
    if (method === 'Target.detachedFromTarget' && targets.get(params.sessionId)?.parent === target) {
      remove(params.sessionId);
    }
    target.receive(method, params);
  }
  function end() {
    // A detached attachment has no settings left to restore.
    for (const target of targets.values()) {
      target.end();
      watches.detached(target);
    }
    watches.end();
    targets.clear();
  }
  return { root, watch: watches.watch, settleAttachments, receive, end };
}

function syncChildren(targets, { types, markPartial }) {
  for (const target of targets.values()) {
    if (target.verified) void configureChild(target, types, markPartial);
  }
}

async function configureChild(target, types, markPartial) {
  try {
    await target.serialize(() => updateFilter(target, types));
  } catch (error) {
    // A target can close during reconfiguration. A verified child can still provide its own events.
    if (unsupportedAutoAttach(error)) markPartial();
  }
}
