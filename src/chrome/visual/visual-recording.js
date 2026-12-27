import { bindAgentRecording } from './agent-recording.js';

// A day. The timer only ends a forgotten recording before its frames fill the browser's memory.
export const maxClipDuration = 86_400_000;
// Frames are skipped while the next page loads, so a slow page or a sign-in step can take its time.
const maxNavigationWait = 300_000;

/**
 * @typedef {object} VisualRecordingOptions
 * @property {() => void} [onChange]
 * @property {() => number} [now]
 * @property {typeof setTimeout} [setTimeout]
 * @property {typeof clearTimeout} [clearTimeout]
 * @property {() => string} [newId]
 */

export function createVisualRecording(
  { browser, controller, ui, capture, observePointer, encode },
  /** @type {VisualRecordingOptions} */ { onChange, now = () => Date.now(), setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout, newId = () => crypto.randomUUID() } = {},
) {
  const state = { recording: undefined };
  const { armPointer, pointer } = recordingPointer(observePointer);
  const ports = { browser, controller, ui, capture, armPointer, pointer };

  const { stop, close } = bindRecordingStop(state, { pointer, ui, clearTimer, onChange });
  const start = bindRecordingStart(ports, { state, stop, close, onChange, setTimer, newId });
  const frame = bindRecordingFrames(ports, { state, stop, now });
  function stopOwned(panel, id) {
    const session = state.recording;
    if (session?.panel === panel && session.id === id) return stop(session);
  }
  const { interrupt, ...agent } = bindAgentRecording(
    { browser, controller, start, frame, encode },
    { setTimer, clearTimer, stopOwned },
  );
  function stopTab(tabId) {
    const session = state.recording;
    if (session?.tabId !== tabId) return;
    // Detach can precede tab release. A detach during cleanup already has a stop in progress.
    if (!session.abort.signal.aborted) interrupt(session.id);
    return stop(session);
  }
  return {
    ...agent,
    start, frame,
    navigation: (tabId) => {
      const session = state.recording;
      if (session?.tabId !== tabId) return;
      if (!session.followNavigation) return stop(session);
      session.navigationRevision++;
      session.navigationDeadline ??= now() + maxNavigationWait;
    },
    active: () => Boolean(state.recording),
    status: () =>
      state.recording && {
        followNavigation: state.recording.followNavigation,
        pointerOverlay: state.recording.pointerOverlay,
      },
    stopAll: () => stop(),
    stopTab,
    stopPanel: (panel) => { if (state.recording?.panel === panel) return stop(state.recording); },
    stopOwned,
  };
}

function bindRecordingStop(state, { pointer, ui, clearTimer, onChange }) {
  function stop(session = state.recording) {
    if (!session) return;
    return session.dispose ? session.dispose() : close(session);
  }

  function close(session) {
    if (session.closing) return session.closing;
    const { promise, resolve, reject } = Promise.withResolvers();
    session.closing = promise;
    session.abort.abort();
    clearTimer(session.timer);
    async function cleanup() {
      try {
        await session.ready.catch(() => {});
        await session.updating?.catch(() => {});
        await session.pointerReady?.catch(() => {});
        if (session.pointerDocument) await pointer(session, session.pointerDocument, 'stop').catch(() => {});
        await session.capture?.close();
        if (session.badged) await ui.setBadge(session.tabId, '').catch(() => {});
      } finally {
        // The reservation stays in place until its one shared cleanup finishes.
        state.recording = undefined;
        onChange();
      }
    }
    cleanup().then(resolve, reject);
    return promise;
  }

  return { stop, close };
}

function recordingPointer(observePointer) {
  const pointer = (session, scope, kind) =>
    observePointer(session.tabId, scope.documentId, { origin: scope.origin, id: session.id, kind });
  async function armPointer(session, scope) {
    if (!session.pointerOverlay || session.pointerDocument?.documentId === scope.documentId) return;
    session.pointerReady = pointer(session, scope, 'start');
    await session.pointerReady;
    session.pointerDocument = scope;
  }
  return { pointer, armPointer };
}

async function prepareRecording({ browser, ui, capture, armPointer }, session, { close, scopeReady }) {
  const { windowId, tabId } = session;
  const scope = await scopeReady;
  session.abort.signal.throwIfAborted();
  session.dispose = scope.features.register(() => close(session));
  if ((await browser.activeTab(windowId))?.id !== tabId) throw new Error('Activate the shared tab before recording it.');
  if (session.navigationDeadline) throw new Error('The tab is navigating. Start recording after it loads.');
  await scope.check();
  session.abort.signal.throwIfAborted();
  session.scope = scope;
  await ui.setBadgeColor(tabId, '#b83434');
  session.abort.signal.throwIfAborted();
  await ui.setBadge(tabId, 'REC');
  session.badged = true;
  session.abort.signal.throwIfAborted();
  session.capture = await capture.open({ tabId, kind: 'recording', origin: scope.origin, documentId: scope.documentId, signal: session.abort.signal, ...(session.region && { region: session.region }) });
  await armPointer(session, scope);
  await scope.check();
  session.abort.signal.throwIfAborted();
}

function bindRecordingStart(ports, { state, stop, close, onChange, setTimer, newId }) {
  return async function start({ panel, tabId, windowId, followNavigation = false, pointerOverlay = false, region, owner, signal, preparedScope }) {
    signal?.throwIfAborted();
    if (state.recording) throw new Error('Finish the current clip before recording again.');
    const session = { id: newId(), panel, tabId, windowId, followNavigation, pointerOverlay, region, owner, navigationRevision: 0, abort: new AbortController() };
    state.recording = session;
    const cancel = () => session.abort.abort(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const scopeReady = preparedScope ?? ports.controller.visualScope(tabId, owner);
    session.ready = prepareRecording(ports, session, { close, scopeReady });

    try {
      await session.ready;
      session.abort.signal.throwIfAborted();
      session.timer = setTimer(() => { void stop(session); }, maxClipDuration);
      onChange();
      return { id: session.id, origin: session.scope.origin };
    } catch (error) {
      await stop(session);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  };
}

async function updateRecordingScope({ browser, controller, ui }, session, { now, signal }) {
  if (now() >= session.navigationDeadline) throw session.navigationError ?? new Error('The next page did not load in time.');
  const revision = session.navigationRevision;
  try {
    if ((await browser.tab(session.tabId)).status !== 'complete') return true;
    const next = await controller.visualScope(session.tabId, session.owner);
    // The share follows the tab to other sites, so only a new share ends the recording.
    if (next.grant !== session.scope.grant) {
      session.navigationError = new Error('The tab grant changed.');
      return true;
    }
    session.navigationError = undefined;
    await next.check();
    await ui.setBadgeColor(session.tabId, '#b83434');
    signal.throwIfAborted();
    // Chrome clears per-tab badges when the page navigates.
    if (session.navigationRevision !== revision) return true;
    await ui.setBadge(session.tabId, 'REC');
    signal.throwIfAborted();
    if (session.navigationRevision !== revision) return true;
    session.scope = next;
    session.navigationDeadline = undefined;
  } catch {
    signal.throwIfAborted();
    return true;
  }
}

function currentRecording({ recording }, panel, id) {
  if (!recording || recording.panel !== panel || recording.id !== id || recording.abort.signal.aborted) {
    throw new Error('The recording ended.');
  }
  if (recording.inFlight) throw new Error('The previous recording frame is still processing.');
  return recording;
}

function canRetryNavigation(session, now) {
  return session.navigationDeadline && now() < session.navigationDeadline && !session.abort.signal.aborted;
}

function bindPointerReader(session, scope, pointer) {
  return session.pointerOverlay ? () => pointer(session, scope, 'read') : undefined;
}

function bindRecordingFrames(ports, { state, stop, now }) {
  const { armPointer, pointer } = ports;
  return async function frame(panel, id) {
    const session = currentRecording(state, panel, id);
    session.inFlight = true;
    try {
      await session.ready;
      const { signal } = session.abort;
      if (session.navigationDeadline) {
        session.updating = updateRecordingScope(ports, session, { now, signal });
        const skip = await session.updating;
        if (skip || session.navigationDeadline) return { skipped: true };
        signal.throwIfAborted();
      }
      const scope = session.scope;
      await scope.check();
      signal.throwIfAborted();
      await armPointer(session, scope);
      signal.throwIfAborted();
      let image;
      try {
        const readPointer = bindPointerReader(session, scope, pointer);
        image = await scope.capture(() => session.capture.frame(scope.documentId, readPointer, scope.origin));
      } catch (error) {
        if (error.name !== 'CaptureGeometryChanged') throw error;
      }
      await scope.check();
      signal.throwIfAborted();
      if (session.navigationDeadline) return { skipped: true };
      return image ?? { skipped: true };
    } catch (error) {
      if (canRetryNavigation(session, now)) return { skipped: true };
      await stop(session);
      throw error;
    } finally {
      session.inFlight = false;
    }
  };
}
