// Omitted limits ask Chrome for body buffers. Metadata-only observers explicitly request zero.
export const metadataNetworkSettings = { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 };

const networkLimits = ['maxTotalBufferSize', 'maxResourceBufferSize', 'maxPostDataSize'];

/** @param {object[]} requirements */
function networkSettings(requirements) {
  const settings = {};
  for (const key of networkLimits) {
    const values = requirements.map((requirement) => requirement[key]);
    const largest = Math.max(...values.filter(Number.isFinite), 0);
    if (largest > 0 || values.every((value) => value === 0)) settings[key] = largest;
  }
  // Chrome uses opt-in switches for additional event and buffer capabilities.
  for (const key of ['reportDirectSocketTraffic', 'enableDurableMessages']) {
    if (requirements.some((requirement) => requirement[key] === true)) settings[key] = true;
  }
  return Object.keys(settings).length ? settings : undefined;
}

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
  return { receive, mainWorld, byId: (id) => contexts.get(id), clear: () => contexts.clear() };
}

function domainState(name, { send, contextRegistry, active }) {
  const holders = new Map();
  let applied;
  let queue = Promise.resolve();
  function serialize(work) {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }
  async function reconcile() {
    const next = holders.size
      ? { settings: name === 'Network' ? networkSettings([...holders.values()]) : undefined }
      : undefined;
    if (JSON.stringify(next) === JSON.stringify(applied)) return;
    if (next) await send(`${name}.enable`, next.settings);
    else await send(`${name}.disable`);
    applied = next;
    if (!next && name === 'Runtime') contextRegistry.clear();
  }
  function hold(settings = {}) {
    const token = Symbol(name);
    const requirements = { ...settings };
    const ready = serialize(async () => {
      active();
      holders.set(token, requirements);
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
  function hold(name, settings) {
    active();
    if (!domains.has(name)) domains.set(name, domainState(name, { send, contextRegistry, active }));
    return domains.get(name).hold(settings);
  }
  function end() {
    ended = true;
    contextRegistry.clear();
    for (const domain of domains.values()) domain.end();
  }
  return { hold, end, contextRegistry };
}
