// Runs in the page. A background tab, a minimized window and a fully covered window are all hidden.
export function pageHidden() {
  return document.visibilityState === 'hidden';
}
