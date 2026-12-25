const featureName = 'highlight';

function highlightTarget({ browser, newId }, state, { main, entry, input }) {
  const { tabId } = main;
  const { documentId, origin } = entry;
  const { ref, color } = input;
  const highlightId = newId();
  const run = (kind, options = {}) =>
    browser.runInPage(tabId, documentId, { kind, ref, origin, highlightId, ...options });
  const ready = Promise.withResolvers();
  const overlay = {
    ref,
    async suspend(hidden) {
      if (await ready.promise) await run('highlight-visibility', { hidden }).catch(() => undefined);
    },
    async show() {
      try {
        const receipt = await run('highlight-show', { color, hidden: Boolean(state.hiddenGlow) });
        ready.resolve(receipt.highlighted);
        return receipt;
      } finally {
        ready.resolve(false);
      }
    },
    async dispose() {
      if (state.highlight === overlay) delete state.highlight;
      await run('highlight-clear');
    },
  };
  return overlay;
}

export async function changeHighlight(context, target, { input, signal }) {
  const { main, scope } = target;
  const { features, pageSignal, tabId } = main;
  const state = context.tabs.get(tabId);
  if (input.highlight === 'hide') return hideHighlight(state, features, input.ref);
  const overlay = highlightTarget(context, state, { ...target, input });
  return features.start(featureName, {
    signal,
    lifetime: pageSignal,
    reuse: () => false,
    async create(active) {
      await scope.check();
      active.throwIfAborted();
      try {
        state.highlight = overlay;
        const receipt = await overlay.show();
        if (!receipt.highlighted) delete state.highlight;
        return { value: receipt, dispose: () => overlay.dispose() };
      } catch (error) {
        await overlay.dispose().catch(() => undefined);
        throw error;
      }
    },
  });
}

async function hideHighlight(state, features, ref) {
  if (state.highlight?.ref !== ref) return { highlighted: false };
  await features.disposer(featureName)?.();
  return { highlighted: false };
}
