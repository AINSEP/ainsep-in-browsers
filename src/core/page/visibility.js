// Runs in the page. A background tab, a minimized window and a fully covered window are all hidden.
export function pageHidden() {
  return document.visibilityState === 'hidden';
}

// Runs in the page before a scroll and remembers when that scroll ends.
export function watchScroll() {
  globalThis.__ainsepScrollEnd = new Promise((resolve) => {
    // The event does not bubble from a scrolled element, so capture it. An event cannot leave the page, so drop it.
    document.addEventListener('scrollend', () => resolve(undefined), { capture: true, once: true });
  });
}

// Runs in the page after watchScroll. Resolves when the scroll has ended, or at the limit if nothing scrolled here.
export function scrollEnded(limitMs) {
  return Promise.race([globalThis.__ainsepScrollEnd, new Promise((resolve) => setTimeout(resolve, limitMs))]);
}
