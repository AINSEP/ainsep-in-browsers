// This probe runs in the isolated world of the recording's top-level document.
export function observeVisualPointer({ kind, origin, id }) {
  // Chrome reports "file://" inside a file page while its address has the origin "null", so that origin is not compared.
  if (origin !== 'null' && location.origin !== origin) return { error: 'The recording moved to another site.' };
  const key = '__ainsepVisualPointer';
  const state = globalThis[key];
  function stop() {
    if (state?.id !== id) return { stopped: false };
    state.abort.abort();
    delete globalThis[key];
    return { stopped: true };
  }

  function read() {
    if (state?.id !== id || document.visibilityState !== 'visible') return {};
    const now = performance.now();
    const sample = (entry) => {
      if (!entry || entry.width !== visualViewport.width || entry.height !== visualViewport.height || entry.scale !== visualViewport.scale) return;
      const ageMs = Math.round(now - entry.at);
      return ageMs >= 0 && ageMs <= 1800 ? { x: entry.x, y: entry.y, ageMs } : undefined;
    };
    return { position: sample(state.position), click: sample(state.click) };
  }

  if (kind === 'stop') return stop();
  if (kind === 'read') return read();
  if (state?.id === id) return { started: true };
  state?.abort.abort();
  const session = { id, abort: new AbortController() };
  globalThis[key] = session;
  const events = { capture: true, passive: true, signal: session.abort.signal };
  const sensitive = 'input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=textbox], iframe, frame, object, embed, canvas, video';
  function point(event) {
    if (!event.isTrusted || document.visibilityState !== 'visible'
      || event.composedPath().some((element) => element instanceof Element && element.matches(sensitive))) return;
    const { width, height, offsetLeft, offsetTop, scale } = visualViewport;
    const x = (event.clientX - offsetLeft) / width;
    const y = (event.clientY - offsetTop) / height;
    if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return;
    return { x, y, width, height, scale, at: performance.now() };
  }
  window.addEventListener('pointermove', (event) => {
    if (event.isTrusted) session.position = point(event);
  }, events);
  window.addEventListener('click', (event) => {
    if (event.isTrusted && event.detail > 0) session.click = point(event);
  }, events);
  function clear() {
    session.position = undefined;
    session.click = undefined;
  }
  window.addEventListener('blur', clear, events);
  document.addEventListener('visibilitychange', clear, events);
  window.addEventListener('pagehide', () => {
    session.abort.abort();
    if (globalThis[key] === session) delete globalThis[key];
  }, events);
  document.addEventListener('pointerleave', (event) => { if (event.isTrusted) session.position = undefined; }, { ...events, capture: false });
  return { started: true };
}
