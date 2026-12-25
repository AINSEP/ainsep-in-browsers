import { activeFrame } from '../core/scoped-document.js';
import { webUrl } from '../core/urls.js';

const identities = new WeakMap();

function targetId(api, info, newId) {
  let targets = identities.get(api);
  if (!targets) {
    targets = new Map();
    identities.set(api, targets);
  }
  let state = targets.get(info.targetId);
  if (!state) {
    state = { workerId: newId(), count: 0 };
    targets.set(info.targetId, state);
  }
  state.count++;
  return {
    workerId: state.workerId,
    release: () => {
      if (--state.count === 0) targets.delete(info.targetId);
    },
  };
}

async function readController({ tabId, getFrames, readWorker }, active) {
  if (!active()) return {};
  const frame = activeFrame(await getFrames(tabId), 0);
  const origin = webUrl(frame?.url)?.origin;
  if (!active() || !origin || !frame?.documentId) return {};
  const { scriptUrl } = await readWorker({ tabId, documentId: frame.documentId, origin });
  return { scriptUrl, origin, documentId: frame.documentId };
}

function controlledDocument(scope, active) {
  let pending;
  let generation = 0;
  function check(observing = active) {
    if (!observing()) return Promise.resolve({});
    if (pending) return pending;
    const opening = readController(scope, observing)
      .catch(() => ({}))
      .finally(() => {
        if (pending === opening) pending = undefined;
      });
    pending = opening;
    return opening;
  }
  return {
    async matches(url, observing) {
      const started = generation;
      const controller = await check(observing);
      if (started === generation && controller.scriptUrl === url) return controller.origin;
      return undefined;
    },
    check,
    changed() {
      generation++;
      pending = undefined;
    },
  };
}

// A burst gets one document association check per batch. Bound the queued debugger events during a slow check.
const maxWorkerBatch = 100;

function deliverBatch(report, batch, { origin, child, workerId }) {
  for (const { method, event } of batch) report({ method, event, origin, child, workerId });
}

function workerQueue({ active, document, report }, { child, workerId, skip }) {
  let queued = [];
  let dropped = 0;
  let running = false;
  async function flush() {
    running = true;
    try {
      while (active() && queued.length) {
        const origin = await document.matches(child.info.url, active);
        if (!active()) return;
        const batch = queued;
        const lost = dropped;
        queued = [];
        dropped = 0;
        if (!origin) continue;
        deliverBatch(report, batch, { origin, child, workerId });
        if (lost) skip(lost);
      }
    } finally {
      running = false;
    }
  }
  return (method, event) => {
    if (!active() || (method !== 'Runtime.consoleAPICalled' && method !== 'Runtime.exceptionThrown')) return;
    if (queued.length < maxWorkerBatch) queued.push({ method, event });
    else dropped++;
    if (!running) void flush().catch(() => {});
  };
}

function watchWorker(child, { api, state, document, report, current, observing }) {
  const { info } = child;
  const identity = targetId(api, info, state.newId);
  const observer = { url: info.url, ready: false };
  let active = true;
  current.add(observer);
  const queue = workerQueue(
    { active: () => active && observing(), document, report },
    {
      child,
      workerId: identity.workerId,
      skip: (count) => state.feed?.skip(count),
    },
  );
  const unlisten = child.listen(queue);
  const runtime = child.domains.hold('Runtime');
  void runtime.ready.then(
    () => {
      observer.ready = true;
    },
    () => {},
  );
  return async () => {
    active = false;
    unlisten();
    current.delete(observer);
    identity.release();
    await runtime.release();
  };
}

export async function openWorkerLog(api, state, { scope, report }) {
  let active = true;
  const observing = () => active;
  const document = controlledDocument(scope, observing);
  const current = new Set();
  const watch = state.lease.watchTargets(['service_worker'], (child) =>
    watchWorker(child, { api, state, document, report, current, observing }),
  );
  try {
    await watch.ready;
    state.lease.check();
  } catch (error) {
    active = false;
    await watch.release().catch(() => {});
    throw error;
  }
  return {
    close() {
      active = false;
      return watch.release();
    },
    changed: document.changed,
    async coverage() {
      const { scriptUrl } = await document.check();
      if (scriptUrl && [...current].some(({ url, ready }) => ready && url === scriptUrl)) {
        return { coverage: 'associated-workers' };
      }
      return {
        coverage: 'unavailable',
        reason: scriptUrl
          ? 'The browser did not expose the controlling service worker as an associated debugger target.'
          : 'The current document has no observable service worker controller.',
      };
    },
  };
}
