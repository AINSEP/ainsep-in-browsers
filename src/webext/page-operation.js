import { untilPageAbort, withBrowserDeadline } from '../core/browser-deadline.js';

export async function mainWorldOperation(api, { tabId, documentId, signal }, { func, args, world = 'MAIN' }) {
  signal?.throwIfAborted();
  const pending = api.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    world,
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
