// Runs in the page. A background tab, a minimized window and a fully covered window are all hidden.
export function pageHidden() {
  return document.visibilityState === 'hidden';
}

// Runs in the page. Resolves once the page draws, or after a limit that keeps a page that draws nothing from holding input.
export function nextDrawing(limitMs) {
  return new Promise((resolve) => {
    requestAnimationFrame(resolve);
    setTimeout(resolve, limitMs);
  });
}
