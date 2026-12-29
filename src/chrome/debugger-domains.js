function runtimeContexts() {
  const contexts = new Map();
  function receive(method, event) {
    if (method === 'Runtime.executionContextsCleared') contexts.clear();
    if (method === 'Runtime.executionContextDestroyed') {
      const current = contexts.get(event.executionContextId);
      if (!event.executionContextUniqueId || current?.uniqueId === event.executionContextUniqueId) {
        contexts.delete(event.executionContextId);
      }
    }
    if (method !== 'Runtime.executionContextCreated' || !event.context) return;
    const context = event.context;
    const previous = contexts.get(context.id);
    contexts.delete(context.id);
    contexts.set(context.id, context);
    return previous;
  }
  function mainWorld(frameId) {
    // The new renderer may announce its context before the old one announces destruction.
    return [...contexts.values()].findLast(({ auxData }) => auxData?.isDefault && auxData.frameId === frameId)
      ?.uniqueId;
  }
  const isolatedWorlds = () => [...contexts.values()].filter(({ auxData }) => auxData?.type === 'isolated');
  return { receive, mainWorld, isolatedWorlds, byId: (id) => contexts.get(id), clear: () => contexts.clear() };
}

function domainState(name, { send, contextRegistry, active }) {
  const holders = new Set();
  let applied = false;
  let queue = Promise.resolve();
  function serialize(work) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }
  // Enabled with Chrome's own buffer sizes, so the browser keeps request and response bodies.
  async function reconcile() {
    const next = holders.size > 0;
    if (next === applied) return;
    await send(`${name}.${next ? 'enable' : 'disable'}`);
    applied = next;
    if (!next && name === 'Runtime') contextRegistry.clear();
  }
  function hold() {
    const token = Symbol(name);
    const ready = serialize(async () => {
      active();
      holders.add(token);
      try {
        await reconcile();
        active();
      } catch (error) {
        holders.delete(token);
        if (name === 'Runtime' && !applied) contextRegistry.clear();
        throw error;
      }
    });
    let releasing;
    function release() {
      return (releasing ??= serialize(async () => {
        if (holders.delete(token)) await reconcile();
      }));
    }
    return { ready, release };
  }
  return { hold, end: () => holders.clear() };
}

export function createDebuggerDomains(send) {
  const contextRegistry = runtimeContexts();
  const domains = new Map();
  let ended = false;
  function active() {
    if (ended) throw new Error('The Chrome debugger target ended.');
  }
  function hold(name) {
    active();
    if (!domains.has(name)) domains.set(name, domainState(name, { send, contextRegistry, active }));
    return domains.get(name).hold();
  }
  function end() {
    ended = true;
    contextRegistry.clear();
    for (const domain of domains.values()) domain.end();
  }
  return { hold, end, contextRegistry };
}
