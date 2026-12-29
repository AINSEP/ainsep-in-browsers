// Pages rarely wait this long for a reply they need to settle. An open stream or long poll would keep them busy forever.
const streamAfterMs = 5000;
const eventStream = /^text\/event-stream\b/i; // Servers can append a charset to the type.

function isEventStream(headers = []) {
  return headers.some(({ name, value }) => name.toLowerCase() === 'content-type' && eventStream.test(value));
}

// Observe request lifetimes through the browser's host permissions, without retaining URLs or payloads.
export function observeNetwork(api, tabId) {
  const { onBeforeRequest, onHeadersReceived, onBeforeRedirect, onCompleted, onErrorOccurred } = api.webRequest;
  const open = new Map();
  let changedAt = Date.now();
  const filter = { tabId, urls: ['<all_urls>'] };
  function start({ requestId, type }) {
    changedAt = Date.now();
    open.set(requestId, { startedAt: changedAt, stream: type === 'websocket' });
  }
  function headers({ requestId, responseHeaders }) {
    const request = open.get(requestId);
    if (request && isEventStream(responseHeaders)) request.stream = true;
  }
  function end({ requestId }) {
    if (open.delete(requestId)) changedAt = Date.now();
  }
  function stop() {
    onBeforeRequest.removeListener(start);
    onHeadersReceived.removeListener(headers);
    onBeforeRedirect.removeListener(end);
    onCompleted.removeListener(end);
    onErrorOccurred.removeListener(end);
  }
  function read() {
    const recent = Date.now() - streamAfterMs;
    const pending = [...open.values()].filter(({ stream, startedAt }) => !stream && startedAt > recent).length;
    return { pending, streams: open.size - pending, changedAt };
  }
  try {
    onBeforeRequest.addListener(start, filter);
    onHeadersReceived.addListener(headers, filter, ['responseHeaders']);
    // The destination starts its own observable request, if the browser can report it at all.
    onBeforeRedirect.addListener(end, filter);
    onCompleted.addListener(end, filter);
    onErrorOccurred.addListener(end, filter);
  } catch (error) {
    stop();
    throw error;
  }
  return { read, stop };
}
