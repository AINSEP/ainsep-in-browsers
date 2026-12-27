import { BrowserToolError, toolFailures } from '../protocol/errors.js';
import { webUrl } from './urls.js';

export function activeFrame(frames, frameId) {
  return frames?.find((frame) => frame.frameId === frameId && frame.documentLifecycle === 'active');
}

export async function verifyDocument(getFrames, { tabId, documentId, origin, signal, check }) {
  signal?.throwIfAborted();
  const frames = await getFrames(tabId);
  const root = activeFrame(frames, 0);
  if (!root || root.documentId !== documentId || webUrl(root.url)?.origin !== origin) {
    throw new BrowserToolError('The shared page changed before the operation finished.', toolFailures.navigation);
  }
  await check?.();
  signal?.throwIfAborted();
  return root;
}
