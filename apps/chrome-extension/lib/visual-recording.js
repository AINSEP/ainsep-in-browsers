export const maxClipDuration = 120_000;
const maxNavigationWait = 8_000;

export function createVisualRecording({ browser, controller, action, onChange }) {
  let recording;

  function stop(session = recording) {
    if (!session) return;
    if (session.closing) return session.closing;
    session.abort.abort();
    clearTimeout(session.timer);
    session.closing = (async () => {
      try {
        await session.ready.catch(() => {});
        if (session.pointerDocument) await pointer(session, session.pointerDocument, 'stop').catch(() => {});
        await session.capture?.close();
        if (session.badged) await action.setBadgeText({ tabId: session.tabId, text: '' }).catch(() => {});
      } finally {
        if (recording === session) recording = undefined;
        onChange();
      }
    })();
    return session.closing;
  }

  function pointer(session, scope, kind) {
    return browser.visualPointer(session.tabId, scope.documentId, { origin: scope.origin, id: session.id, kind });
  }

  async function observePointer(session, scope) {
    if (!session.pointerOverlay || session.pointerDocument?.documentId === scope.documentId) return;
    session.pointerDocument = scope;
    await pointer(session, scope, 'start');
  }

  async function start({ panel, tabId, windowId, followNavigation = false, pointerOverlay = false }) {
    if (recording) throw new Error('Finish the current clip before recording again.');
    const session = { id: crypto.randomUUID(), panel, tabId, followNavigation, pointerOverlay, navigationRevision: 0, abort: new AbortController() };
    recording = session;
    session.ready = (async () => {
      if ((await browser.activeTab(windowId))?.id !== tabId) throw new Error('Activate the shared tab before recording it.');
      const scope = await controller.visualScope(tabId);
      if (session.navigationDeadline) throw new Error('The tab is navigating. Start recording after it loads.');
      await scope.check();
      session.abort.signal.throwIfAborted();
      session.scope = scope;
      await action.setBadgeBackgroundColor({ tabId, color: '#b83434' });
      session.abort.signal.throwIfAborted();
      await action.setBadgeText({ tabId, text: 'REC' });
      session.badged = true;
      session.abort.signal.throwIfAborted();
      session.capture = await browser.openCapture({ tabId, origin: scope.origin, documentId: scope.documentId, signal: session.abort.signal });
      await observePointer(session, scope);
      await scope.check();
      session.abort.signal.throwIfAborted();
    })();

    try {
      await session.ready;
      session.abort.signal.throwIfAborted();
      session.timer = setTimeout(() => { void stop(session); }, maxClipDuration);
      onChange();
      return { id: session.id, origin: session.scope.origin };
    } catch (error) {
      await stop(session);
      throw error;
    }
  }

  async function frame(panel, id) {
    const session = recording;
    if (!session || session.panel !== panel || session.id !== id || session.abort.signal.aborted) throw new Error('The recording ended.');
    if (session.inFlight) throw new Error('The previous recording frame is still processing.');
    session.inFlight = true;
    try {
      await session.ready;
      const { signal } = session.abort;
      if (session.navigationDeadline) {
        if (Date.now() >= session.navigationDeadline) throw new Error('The next page did not load in time.');
        const revision = session.navigationRevision;
        try {
          if ((await browser.tab(session.tabId)).status !== 'complete') return { skipped: true };
          const next = await controller.visualScope(session.tabId);
          if (next.grant !== session.scope.grant || next.origin !== session.scope.origin) {
            throw new Error('The site or tab grant changed.');
          }
          await next.check();
          await action.setBadgeBackgroundColor({ tabId: session.tabId, color: '#b83434' });
          signal.throwIfAborted();
          // Chrome clears per-tab badges when the page navigates.
          if (session.navigationRevision !== revision) return { skipped: true };
          await action.setBadgeText({ tabId: session.tabId, text: 'REC' });
          signal.throwIfAborted();
          if (session.navigationRevision !== revision) return { skipped: true };
          session.scope = next;
          session.navigationDeadline = undefined;
        } catch (error) {
          signal.throwIfAborted();
          if (session.navigationDeadline) return { skipped: true };
          throw error;
        }
      }
      const scope = session.scope;
      await scope.check();
      await observePointer(session, scope);
      let image;
      try {
        const readPointer = session.pointerOverlay ? () => pointer(session, scope, 'read') : undefined;
        image = await session.capture.frame(scope.documentId, readPointer);
      } catch (error) {
        if (error.name !== 'CaptureGeometryChanged') throw error;
      }
      await scope.check();
      signal.throwIfAborted();
      if (session.navigationDeadline) return { skipped: true };
      return image ?? { skipped: true };
    } catch (error) {
      if (session.navigationDeadline && Date.now() < session.navigationDeadline && !session.abort.signal.aborted) return { skipped: true };
      await stop(session);
      throw error;
    } finally {
      session.inFlight = false;
    }
  }

  return {
    start, frame,
    navigation: (tabId) => {
      const session = recording;
      if (session?.tabId !== tabId) return;
      if (!session.followNavigation) return stop(session);
      session.navigationRevision++;
      session.navigationDeadline ??= Date.now() + maxNavigationWait;
    },
    active: () => Boolean(recording),
    stopAll: () => stop(),
    stopTab: (tabId) => { if (recording?.tabId === tabId) return stop(recording); },
    stopPanel: (panel) => { if (recording?.panel === panel) return stop(recording); },
    stopOwned: (panel, id) => { if (recording?.panel === panel && recording.id === id) return stop(recording); },
  };
}
