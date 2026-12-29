import { maxEntries } from '../core/activity-log.js';
import { headerValue, redactHeaderEntries, redactUrl, unavailableBody } from '../core/network-details.js';
import { recordHeaders, requestMetadata, trackRequest } from '../core/network-records.js';

// CDP reports event timestamps in seconds and response phase offsets in milliseconds.
const millisecondsPerSecond = 1000;

export function headerEntries(headers) {
  return Object.entries(headers).flatMap(([name, values]) =>
    // CDP joins repeated header values with newlines in its header dictionary.
    String(values)
      .split('\n')
      .map((value) => ({ name, value })),
  );
}

function elapsed(start, end) {
  if (start >= 0 && end >= start) return end - start;
  return undefined;
}

export function responseTiming(request, response) {
  const meta = requestMetadata(request.entry);
  if (response.protocol) meta.httpVersion = response.protocol;
  const timing = response.timing;
  if (!timing) return;
  Object.assign(meta.timing, {
    dnsMs: elapsed(timing.dnsStart, timing.dnsEnd),
    connectMs: elapsed(timing.connectStart, timing.connectEnd),
    sslMs: elapsed(timing.sslStart, timing.sslEnd),
    sendMs: elapsed(timing.sendStart, timing.sendEnd),
    waitMs: elapsed(timing.sendEnd, timing.receiveHeadersStart),
  });
  if (timing.receiveHeadersEnd >= 0)
    request.receivedAt = timing.requestTime + timing.receiveHeadersEnd / millisecondsPerSecond;
}

export function finishTiming(request, timestamp) {
  const { entry, startedAt, receivedAt } = request;
  const meta = requestMetadata(entry);
  meta.complete = true;
  const total = elapsed(startedAt, timestamp);
  if (total !== undefined) meta.timing.totalMs = total * millisecondsPerSecond;
  if (receivedAt !== undefined) {
    const receive = elapsed(receivedAt, timestamp);
    if (receive !== undefined) meta.timing.receiveMs = receive * millisecondsPerSecond;
  }
}

function extraState(state, id) {
  let slots = state.extraHeaders.get(id);
  if (!slots) {
    slots = { request: { events: [], targets: [] }, response: { events: [], targets: [] } };
    state.extraHeaders.set(id, slots);
    // Some requests never emit the corresponding primary or extra-info event.
    if (state.extraHeaders.size > maxEntries) state.extraHeaders.delete(state.extraHeaders.keys().next().value);
  }
  return slots;
}

function matchExtra({ events, targets }, side) {
  while (events.length && targets.length) {
    const headers = events.shift();
    const entry = targets.shift();
    const details = entry.details;
    recordHeaders(entry, side + 'Headers', headers);
    if (details) {
      const safe = requestMetadata(entry)[side + 'Headers'];
      details[side + 'Headers'] = Object.fromEntries(safe.map(({ name, value }) => [name, value]));
    }
  }
}

export function allowExtra(state, { requestId, entry }) {
  const slots = extraState(state, requestId);
  for (const [side, queue] of Object.entries(slots)) {
    queue.targets.push(entry);
    matchExtra(queue, side);
  }
}

export function addExtra(state, side, { requestId, headers }) {
  // Sanitize at receipt so out-of-order events never queue credential-bearing header values.
  const sanitized = redactHeaderEntries(headerEntries(headers));
  const queue = extraState(state, requestId)[side];
  queue.events.push(sanitized);
  if (queue.events.length > maxEntries) queue.events.shift();
  matchExtra(queue, side);
}

export function noteRedirect(request, response) {
  const { entry } = request;
  const meta = requestMetadata(entry);
  const location = headerValue(response.headers, 'location');
  if (location) meta.redirectUrl = redactUrl(location, entry.url);
  if (entry.details) entry.details.responseBody = unavailableBody('browser does not retain redirect response bodies');
}

// Chrome timestamps the two events at different points in dispatch and exposes unrelated request IDs.
const pairingWindowMs = 250;

function pair(opposite, request) {
  let closest = pairingWindowMs;
  let match;
  for (const candidate of opposite) {
    const difference = Math.abs(candidate.startedAt - request.startedAt);
    if (difference > closest || candidate.key !== request.key) continue;
    closest = difference;
    match = candidate;
  }
  if (match) opposite.delete(match);
  return match;
}

function remember(queue, request) {
  for (const candidate of queue) {
    if (request.startedAt - candidate.startedAt <= pairingWindowMs) break;
    queue.delete(candidate);
  }
  queue.add(request);
  if (queue.size > maxEntries) queue.delete(queue.values().next().value);
}

function pairingKey({ origin, url, method }) {
  return JSON.stringify([origin, redactUrl(url), method]);
}

function observedRequest({ type, initiator, url, method }) {
  // Navigation is already tracked through CDP. A request without a web initiator can belong to the browser itself.
  if (type === 'main_frame' || type === 'sub_frame' || !URL.canParse(initiator)) return;
  const origin = new URL(initiator).origin;
  if (!origin.startsWith('http:') && !origin.startsWith('https:')) return;
  return { origin, url, method, type: type === 'xmlhttprequest' ? 'XHR' : 'Other' };
}

function finishObservation(requests, details) {
  const request = requests.get(details.requestId);
  requests.delete(details.requestId);
  if (!request || request.promoted) return;
  const { entry } = request;
  const meta = requestMetadata(entry);
  meta.complete = true;
  if (details.statusCode !== undefined) entry.status = details.statusCode;
  if (details.error) entry.failed = details.error;
  if (details.redirectUrl) meta.redirectUrl = redactUrl(details.redirectUrl);
  const elapsed = details.timeStamp - request.startedAt;
  if (elapsed >= 0) entry.durationMs = meta.timing.totalMs = Math.round(elapsed);
}

// webRequest sees tab-attributed traffic before a child debugger can enable Network. Keep this metadata even
// when Chrome refuses every debugger command for the tab, including resume and detach.
export function observeChromeNetwork(webRequest, state) {
  if (!webRequest) return;
  const browserStarts = new Set();
  const debuggerStarts = new Set();
  const requests = new Map();
  const redirects = new Map();
  function before(details) {
    const source = observedRequest(details);
    if (!source) return;
    const { requestId, timeStamp: startedAt } = details;
    const previous = redirects.get(requestId);
    redirects.delete(requestId);
    const key = pairingKey(source);
    if (pair(debuggerStarts, { key, startedAt })) return;
    const entry = trackRequest(state, source, { startedAt, previous });
    const request = { entry, key, startedAt, promoted: false };
    remember(browserStarts, request);
    requests.set(requestId, request);
    if (requests.size > maxEntries) requests.delete(requests.keys().next().value);
  }
  function finish(details) {
    finishObservation(requests, details);
  }
  function redirect(details) {
    const previous = requests.get(details.requestId);
    finish(details);
    if (!previous) return;
    redirects.set(details.requestId, previous);
    if (redirects.size > maxEntries) redirects.delete(redirects.keys().next().value);
  }
  function claim(source, startedAt) {
    if (source.type === 'Document') return;
    const key = pairingKey(source);
    const request = pair(browserStarts, { key, startedAt });
    if (!request) {
      remember(debuggerStarts, { key, startedAt });
      return;
    }
    request.promoted = true;
    request.entry.type = source.type;
    return request.entry;
  }
  const close = watchRequests(webRequest, { tabId: state.tabId, before, finish, redirect });
  if (close) return { claim, close };
}

function watchRequests(webRequest, { tabId, before, finish, redirect }) {
  const filter = { tabId, urls: ['<all_urls>'] };
  const listeners = [
    [webRequest.onBeforeRequest, before],
    [webRequest.onBeforeRedirect, redirect],
    [webRequest.onCompleted, finish],
    [webRequest.onErrorOccurred, finish],
  ];
  function close() {
    for (const [event, listener] of listeners) event.removeListener(listener);
  }
  try {
    for (const [event, listener] of listeners) event.addListener(listener, filter);
  } catch {
    // CDP remains usable if Chrome refuses to register the additional metadata observer.
    close();
    return undefined;
  }
  return close;
}
