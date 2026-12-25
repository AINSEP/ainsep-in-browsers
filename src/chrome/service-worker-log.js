import { controlledWorker } from '../core/page/service-worker.js';
import { activeFrame } from '../core/scoped-document.js';
import { webUrl } from '../core/urls.js';
import { injectDocument } from '../webext/browser.js';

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

async function readController(api, { tabId, getFrames }) {
  const frame = activeFrame(await getFrames(tabId), 0);
  const origin = webUrl(frame?.url)?.origin;
  if (!origin || !frame?.documentId) return {};
  const { scriptUrl } = await injectDocument(api, tabId, {
    documentId: frame.documentId,
    func: controlledWorker,
    operation: { origin },
  });
  return { scriptUrl, origin, documentId: frame.documentId };
}

function controlledDocument(api, scope) {
  let pending;
  let generation = 0;
  function check() {
    if (pending) return pending;
    const opening = readController(api, scope)
      .catch(() => ({}))
      .finally(() => {
        if (pending === opening) pending = undefined;
      });
    pending = opening;
    return opening;
  }
  return {
    async matches(url) {
      const started = generation;
      const controller = await check();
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

function watchWorker(child, { api, state, document, report, current }) {
  const { info } = child;
  const identity = targetId(api, info, state.newId);
  const observer = { url: info.url, ready: false };
  let active = true;
  current.add(observer);
  let sequence = Promise.resolve();
  const unlisten = child.listen((method, event) => {
    if (method !== 'Runtime.consoleAPICalled' && method !== 'Runtime.exceptionThrown') return;
    sequence = sequence
      .then(async () => {
        const origin = await document.matches(info.url);
        if (active && origin) report({ method, event, origin, child, workerId: identity.workerId });
      })
      .catch(() => {});
  });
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
  const document = controlledDocument(api, scope);
  const current = new Set();
  const watch = state.lease.watchTargets(['service_worker'], (child) =>
    watchWorker(child, { api, state, document, report, current }),
  );
  try {
    await watch.ready;
    state.lease.check();
  } catch (error) {
    await watch.release().catch(() => {});
    throw error;
  }
  return {
    close: watch.release,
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
