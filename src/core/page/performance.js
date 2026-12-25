// This collector is serialized into the top document's isolated extension world.
export function observePerformance({ origin, action, traceId }) {
  if (location.origin !== origin) return { error: 'The performance document changed.' };
  const slot = Symbol.for('ainsep.performance');
  const types = ['largest-contentful-paint', 'layout-shift', 'event', 'longtask', 'first-input'];
  function install() {
    const supported = types.filter((type) => PerformanceObserver.supportedEntryTypes.includes(type));
    const state = { supported, entries: [], observers: [], traces: new Set(), startedAt: performance.now() };
    for (const type of supported) {
      const observer = new PerformanceObserver((list) => state.entries.push(...list.getEntries().map(project)));
      // The Event Timing specification rounds durations. Its low threshold captures short observed interactions.
      observer.observe({ type, buffered: true, ...(type === 'event' && { durationThreshold: 16 }) });
      state.observers.push(observer);
    }
    addEventListener('pagehide', () => {
      const api = globalThis.browser ?? globalThis.chrome;
      for (const traceId of state.traces) {
        void api.runtime
          .sendMessage({ type: 'ainsep-performance', traceId, data: snapshot(state, true) })
          .catch(() => {});
      }
    });
    return state;
  }
  function project(entry) {
    const { entryType, startTime, duration, value, hadRecentInput, interactionId, initiatorType } = entry;
    return { entryType, startTime, duration, value, hadRecentInput, interactionId, initiatorType };
  }
  function snapshot(state, final = document.visibilityState === 'hidden') {
    for (const observer of state.observers) state.entries.push(...observer.takeRecords().map(project));
    const extra = ['navigation', 'resource', 'paint', 'mark', 'measure'].flatMap((type) =>
      performance.getEntriesByType(type).map(project),
    );
    return {
      timeOrigin: performance.timeOrigin,
      supported: state.supported,
      entries: [...state.entries, ...extra],
      interactionCount: /** @type {Performance & {interactionCount?: number}} */ (performance).interactionCount,
      initialCoverage: state.startedAt === 0 ? 'document-start' : 'buffered',
      final,
    };
  }
  const state = (globalThis[slot] ??= install());
  if (action === 'start') state.traces.add(traceId);
  const result = snapshot(state);
  if (action === 'stop') {
    state.traces.delete(traceId);
    if (!state.traces.size) {
      for (const observer of state.observers) observer.disconnect();
      delete globalThis[slot];
    }
  }
  return result;
}
