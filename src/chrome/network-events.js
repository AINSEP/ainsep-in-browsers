import { maxEntries } from '../core/activity-log.js';
import { headerValue, redactHeaderEntries, redactUrl, unavailableBody } from '../core/network-details.js';
import { recordHeaders, requestMetadata } from '../core/network-records.js';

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
