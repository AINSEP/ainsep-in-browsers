// Browser menu callbacks identify a frame but Chrome does not send the target element.
// Retain only the last trusted target in this document's isolated world until the menu uses it.
// The extension also injects this into tabs that were already open, so a second run must not add a second listener.
if (!globalThis.__ainsepContextPointer) {
  globalThis.__ainsepContextPointer = true;
  window.addEventListener(
    'contextmenu',
    (event) => {
      if (!event.isTrusted) return;
      const target = event.composedPath().find((node) => node instanceof Element);
      if (target) globalThis.__ainsepContextElement = new WeakRef(target);
    },
    { capture: true, passive: true },
  );
}
