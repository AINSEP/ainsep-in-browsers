// This collector is serialized into the top document's isolated extension world.
export function observePerformance({ origin, action, traceId }) {
  // Chrome reports "file://" inside a file page while its address has the origin "null", so that origin is not compared.
  if (origin !== 'null' && location.origin !== origin) return { error: 'The performance document changed.' };
  const slot = Symbol.for('ainsep.performance');
  // Keep recent metric observations during a long trace and report when older events were displaced.
  const maxEntries = 10_000;

  function retain(state, entries) {
    for (const entry of entries) state.entries.push(project(entry));
    state.droppedEntries += state.entries.splice(0, Math.max(0, state.entries.length - maxEntries)).length;
  }

  function install() {
    const types = ['largest-contentful-paint', 'layout-shift', 'event', 'longtask', 'first-input'];
    const supported = types.filter((type) => PerformanceObserver.supportedEntryTypes.includes(type));
    const initialCoverage = document.readyState === 'loading' ? 'buffered' : 'partial';
    const state = { supported, initialCoverage, entries: [], droppedEntries: 0, observers: [], stop: undefined };
    state.observers = supported.map((type) => {
      const observer = new PerformanceObserver((list) => retain(state, list.getEntries()));
      // The Event Timing specification rounds durations. Its low threshold captures short observed interactions.
      observer.observe({ type, buffered: true, ...(type === 'event' && { durationThreshold: 16 }) });
      return observer;
    });
    return state;
  }
  function followPage(state) {
    const { runtime } = globalThis.browser ?? globalThis.chrome;
    const onHide = () =>
      void runtime.sendMessage({ type: 'ainsep-performance', traceId, data: snapshot(state, true) }).catch(() => {});
    addEventListener('pagehide', onHide);
    return () => removeEventListener('pagehide', onHide);
  }
  function project(entry) {
    const { entryType, startTime, duration, value, hadRecentInput, interactionId, initiatorType } = entry;
    return { entryType, startTime, duration, value, hadRecentInput, interactionId, initiatorType };
  }
  function snapshot(state, final = document.visibilityState === 'hidden') {
    for (const observer of state.observers) retain(state, observer.takeRecords());
    const types = ['navigation', 'resource', 'paint', 'mark', 'measure'];
    const entries = state.entries.concat(types.flatMap((type) => performance.getEntriesByType(type).map(project)));
    const { supported, initialCoverage, droppedEntries } = state;
    const { timeOrigin, interactionCount } = performance;
    return { timeOrigin, supported, entries, interactionCount, initialCoverage, droppedEntries, final };
  }
  const state = (globalThis[slot] ??= install());
  if (action === 'start') state.stop ??= followPage(state);
  const result = snapshot(state);
  if (action === 'stop' || !state.stop) {
    for (const observer of state.observers) observer.disconnect();
    state.stop?.();
    delete globalThis[slot];
  }
  return result;
}
