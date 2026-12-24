// Runs in the page. A background tab, a minimized window and a fully covered window are all hidden.
export function pageHidden() {
  return document.visibilityState === 'hidden';
}

// Runs in the page. Resolves at the first drawing after the duration, or at the limit if the page draws nothing.
export function keepDrawing(durationMs, limitMs) {
  return new Promise((resolve) => {
    setTimeout(() => requestAnimationFrame(resolve), durationMs);
    setTimeout(resolve, limitMs);
  });
}
