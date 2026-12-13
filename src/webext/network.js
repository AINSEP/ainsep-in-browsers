// Observe request lifetimes through the browser's host permissions, without retaining URLs or payloads.
export function observeNetwork(api, tabId) {
  const { onBeforeRequest, onCompleted, onErrorOccurred } = api.webRequest;
  const pending = new Set();
  let changedAt = Date.now();
  const filter = { tabId, urls: ['<all_urls>'] };
  function start({ requestId }) {
    pending.add(requestId);
    changedAt = Date.now();
  }
  function end({ requestId }) {
    if (pending.delete(requestId)) changedAt = Date.now();
  }
  function stop() {
    onBeforeRequest.removeListener(start);
    onCompleted.removeListener(end);
    onErrorOccurred.removeListener(end);
  }
  try {
    onBeforeRequest.addListener(start, filter);
    onCompleted.addListener(end, filter);
    onErrorOccurred.addListener(end, filter);
  } catch (error) {
    stop();
    throw error;
  }
  return { read: () => ({ pending: pending.size, changedAt }), stop };
}
