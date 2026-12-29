// A leave prompt can still appear during a provisional load. Both ways to start a watch serialize access to the
// adapter's tab slot, and a watch lasts as long as the tab share unless it was opened only for a leave prompt.
function startWatch(dialogs, scope, { open, onOpen = undefined }) {
  const { tabId, features, signal } = scope;
  let opened = false;
  return features
    .start('dialog-watch', {
      signal,
      reuse: () => dialogs.status(tabId).watching,
      async create(active) {
        opened = true;
        const release = onOpen?.();
        const value = await open(active);
        return {
          value,
          dispose: () => {
            release?.();
            return dialogs.stop(tabId);
          },
        };
      },
    })
    .then((value) => ({ value, opened }));
}

// Ends a leave prompt's watch with its page, until something asks to keep it.
function endWithPage(temporary, { features, pageSignal }) {
  const end = () => void features.disposer('dialog-watch')?.();
  function keep() {
    pageSignal.removeEventListener('abort', end);
    temporary.delete(features);
  }
  pageSignal.addEventListener('abort', end, { once: true });
  temporary.set(features, keep);
  return keep;
}

export function bindDialogWatches(dialogs, tabs) {
  // Only watches opened for a leave prompt end when the page goes away.
  const temporary = new WeakMap();
  const automatic = new WeakMap();

  async function watch(scope) {
    temporary.get(scope.features)?.();
    const open = (signal) => dialogs.watch({ ...scope, pageSignal: undefined, signal });
    const { value, opened } = await startWatch(dialogs, scope, { open });
    return opened ? value : { watching: true };
  }

  async function recover(scope) {
    // An interrupted Page.enable can still be settling and clearing its feature slot after detach.
    await scope.features.get('dialog-watch').catch(() => {});
    return watch(scope);
  }

  return {
    ...dialogs,
    opening: (tabId) => dialogs.opening(tabId),
    watch,
    watchShared(scope) {
      const abort = new AbortController();
      automatic.set(scope.features, abort);
      const active = {
        ...scope,
        signal: AbortSignal.any([scope.signal, abort.signal]),
        onRecovered: () => recover(active),
      };
      return watch(active);
    },
    async watchLeaving(scope) {
      const { features, pageSignal } = scope;
      await startWatch(dialogs, scope, {
        open: (signal) => dialogs.watchLeaving({ ...scope, pageSignal: AbortSignal.any([pageSignal, signal]) }),
        onOpen: () => endWithPage(temporary, scope),
      });
      return temporary.has(features) ? features.disposer('dialog-watch') : undefined;
    },
    stop(tabId) {
      const features = tabs.get(tabId)?.developer.features;
      if (!features) return;
      // The old watch may have lost its feature slot while a recovery is still queued.
      automatic.get(features)?.abort();
      automatic.delete(features);
      return features.disposer('dialog-watch')?.();
    },
  };
}
