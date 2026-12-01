export async function verifyDocument(api, { tabId, documentId, origin, signal, check, getFrames = (id) => api.webNavigation.getAllFrames({ tabId: id }) }) {
  signal?.throwIfAborted();
  const frames = await getFrames(tabId);
  const root = frames?.find(({ frameId }) => frameId === 0);
  if (!root || root.documentId !== documentId || root.documentLifecycle !== 'active' || new URL(root.url).origin !== origin) {
    throw new Error('The shared page changed before the operation finished.');
  }
  await check?.();
  signal?.throwIfAborted();
  return root;
}
