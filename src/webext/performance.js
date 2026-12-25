import { observePerformance } from '../core/page/performance.js';
import { webUrl } from '../core/urls.js';
import { injectDocument } from './browser.js';

function observeDocument(api, scope, operation) {
  const { tabId, documentId, origin } = scope;
  return injectDocument(api, tabId, { documentId, func: observePerformance, operation: { ...operation, origin } });
}

function trackDocuments(api, initial, traceId) {
  const snapshots = new Map();
  const pending = new Set();
  let current = initial;
  function eventData(data) {
    if (data?.entries && Array.isArray(data.supported)) snapshots.set(data.timeOrigin, data);
  }
  async function observe(action, document) {
    eventData(await observeDocument(api, document, { action, traceId }));
  }
  function navigate({ tabId, documentId, url }) {
    const origin = webUrl(url)?.origin;
    if (!documentId || !origin) return;
    current = { tabId, documentId, origin };
    const opening = observe('start', current).catch(() => {});
    pending.add(opening);
    void opening.then(() => pending.delete(opening));
  }
  return {
    navigate,
    eventData,
    start: () => observe('start', initial),
    async finish() {
      await Promise.all(pending);
      await observe('stop', current).catch(() => {});
      return [...snapshots.values()].sort((left, right) => left.timeOrigin - right.timeOrigin);
    },
  };
}

export function createWebPerformance(api) {
  const traces = new Map();
  return {
    metrics: (scope) => observeDocument(api, scope, { action: 'read' }),
    async open(scope, traceId) {
      const trace = trackDocuments(api, scope, traceId);
      traces.set(scope.tabId, { trace, traceId });
      try {
        await trace.start();
      } catch (error) {
        traces.delete(scope.tabId);
        throw error;
      }
      return async () => {
        // Keep the trace registered until the final read so late pagehide snapshots can settle.
        const timeline = await trace.finish();
        traces.delete(scope.tabId);
        return timeline;
      };
    },
    navigationCommitted(event) {
      if (event.frameId === 0) traces.get(event.tabId)?.trace.navigate(event);
    },
    receive({ traceId, data }, sender) {
      const active = sender.frameId === 0 && traces.get(sender.tab?.id);
      if (active && active.traceId === traceId) active.trace.eventData(data);
    },
  };
}
