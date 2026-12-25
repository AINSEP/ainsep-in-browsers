// This collector is serialized into the top document's isolated extension world.
export function observePerformance({ origin, action, traceId }) {
  if (location.origin !== origin) return { error: 'The performance document changed.' };
  const slot = Symbol.for('ainsep.performance');

  function install() {
    const types = ['largest-contentful-paint', 'layout-shift', 'event', 'longtask', 'first-input'];
    const supported = types.filter((type) => PerformanceObserver.supportedEntryTypes.includes(type));
    const state = { supported, entries: [], observers: [], traces: new Set(), events: new AbortController() };
    for (const type of supported) {
      const observer = new PerformanceObserver((list) => state.entries.push(...list.getEntries().map(project)));
      // The Event Timing specification rounds durations. Its low threshold captures short observed interactions.
      observer.observe({ type, buffered: true, ...(type === 'event' && { durationThreshold: 16 }) });
      state.observers.push(observer);
    }
    addEventListener('pagehide', () => publish(state), { signal: state.events.signal });
    return state;
  }
  function publish(state) {
    const api = globalThis.browser ?? globalThis.chrome;
    for (const traceId of state.traces) {
      const payload = { type: 'ainsep-performance', traceId, data: snapshot(state, true) };
      void api.runtime.sendMessage(payload).catch(() => {});
    }
  }
  function project(entry) {
    const { entryType, startTime, duration, value, hadRecentInput, interactionId, initiatorType } = entry;
    return { entryType, startTime, duration, value, hadRecentInput, interactionId, initiatorType };
  }
  function snapshot(state, final = document.visibilityState === 'hidden') {
    for (const observer of state.observers) state.entries.push(...observer.takeRecords().map(project));
    const types = ['navigation', 'resource', 'paint', 'mark', 'measure'];
    const entries = state.entries.concat(types.flatMap((type) => performance.getEntriesByType(type).map(project)));
    return {
      timeOrigin: performance.timeOrigin,
      supported: state.supported,
      entries,
      interactionCount: performance.interactionCount,
      initialCoverage: 'buffered',
      final,
    };
  }
  const state = (globalThis[slot] ??= install());
  if (action === 'start') state.traces.add(traceId);
  const result = snapshot(state);
  if (action === 'stop' && state.traces.delete(traceId) && !state.traces.size) {
    for (const observer of state.observers) observer.disconnect();
    state.events.abort();
    delete globalThis[slot];
  }
  return result;
}
