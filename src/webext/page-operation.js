import { withBrowserDeadline } from '../core/browser-deadline.js';

export async function untilPageAbort(promise, signal) {
  if (!signal) return promise;
  const { promise: aborted, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export async function mainWorldOperation(api, { tabId, documentId, signal }, { func, args }) {
  signal?.throwIfAborted();
  const pending = api.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world: 'MAIN',
    func,
    args,
  });
  const [entry] = await untilPageAbort(pending, signal);
  if (entry?.error) throw entry.error;
  if (entry?.result?.error) throw new Error(entry.result.error);
  if (!entry?.result) throw new Error('The document did not answer the page operation.');
  return entry.result;
}

export async function clearMainWorldOperation(api, scope, script) {
  try {
    await withBrowserDeadline(
      mainWorldOperation(api, { ...scope, signal: undefined }, script),
      'The original document did not answer cleanup.',
    );
  } catch {
    // Navigation may have destroyed the document, along with its data and listener.
  }
}
