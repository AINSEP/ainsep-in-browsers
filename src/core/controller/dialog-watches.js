// A leave prompt can still appear during a provisional load. Both ways to start a watch
// share the committed page's lifetime and serialize access to the adapter's tab slot.
function startWatch(dialogs, scope, open) {
  const { tabId, features, pageSignal, signal } = scope;
  let opened = false;
  return features
    .start('dialog-watch', {
      signal,
      lifetime: pageSignal,
      reuse: () => dialogs.status(tabId).watching,
      async create(active) {
        opened = true;
        const value = await open(active);
        return { value, dispose: () => dialogs.stop(tabId) };
      },
    })
    .then((value) => ({ value, opened }));
}

export function bindDialogWatches(dialogs, tabs) {
  return {
    ...dialogs,
    async watch(scope) {
      const { value, opened } = await startWatch(dialogs, scope, (signal) => dialogs.watch({ ...scope, signal }));
      return opened ? value : { watching: true };
    },
    async watchLeaving(scope) {
      await startWatch(dialogs, scope, (pageSignal) => dialogs.watchLeaving({ ...scope, pageSignal }));
    },
    opening(tabId) {
      const opening = dialogs.opening(tabId);
      if (!opening) return undefined;
      return { ...opening, stop: disposer(tabId) };
    },
    stop: (tabId) => disposer(tabId)?.(),
  };

  function disposer(tabId) {
    return tabs.get(tabId)?.developer.features.disposer('dialog-watch');
  }
}
