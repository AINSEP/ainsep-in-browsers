// The isolated extension world observes the top document's actual controller.
export function controlledWorker({ origin }) {
  if (location.origin !== origin) return { error: 'The service worker document changed.' };
  return { scriptUrl: navigator.serviceWorker?.controller?.scriptURL ?? null };
}
