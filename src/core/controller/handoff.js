export async function authState(browser, tabId, url) {
  const frames = await browser.frames(tabId);
  const frame = frames?.find(
    (entry) => entry.frameId === 0 && entry.documentLifecycle === 'active' && entry.url === url.href,
  );
  if (!frame?.documentId) return;
  const state = await browser.runInPage(tabId, frame.documentId, { kind: 'auth-state', origin: url.origin });
  return { ...state, documentId: frame.documentId };
}

export async function waitForHandoff(wait, { tabId, signal }) {
  if (!wait) return { tabId, status: 'ready' };
  signal?.throwIfAborted();
  const aborted = Promise.withResolvers();
  const cancel = () => aborted.reject(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (!(await Promise.race([wait.promise, aborted.promise]))) throw new Error('The tab was released during handoff.');
    return { tabId, status: 'ready' };
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export function shouldResumeHandoff(initial, current, { documentId, reason }) {
  return (
    current &&
    current.documentId === documentId &&
    current.documentId !== initial?.documentId &&
    !current.challenge &&
    (current.signedIn || (reason === 'verification' && initial?.challenge))
  );
}
