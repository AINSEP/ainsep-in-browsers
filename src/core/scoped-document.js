import { BrowserToolError, toolFailures } from '../protocol/errors.js';
export async function verifyDocument(getFrames, { tabId, documentId, origin, signal, check }) {
  signal?.throwIfAborted();
  const frames = await getFrames(tabId);
  const root = frames?.find(({ frameId }) => frameId === 0);
  if (!root || root.documentId !== documentId || root.documentLifecycle !== 'active' || new URL(root.url).origin !== origin) {
    throw new BrowserToolError('The shared page changed before the operation finished.', toolFailures.navigation);
  }
  await check?.();
  signal?.throwIfAborted();
  return root;
}
