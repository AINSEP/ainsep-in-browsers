import { maxEntries } from '../core/activity-log.js';
import { redactUrl, unavailableBody } from '../core/network-details.js';
import { appliedRoute, canReplaceBody, responseHeaders as amendedHeaders } from '../core/network-routes.js';
import { requestMetadata, trackRequest } from '../core/network-records.js';
import { clip } from '../core/bounded-text.js';
import { requestHeaders, responseHeaders, watchRequestDetails } from './network-details.js';

// Data and tracking URLs can be very long. Their start identifies them.
const maxUrlLength = 1000;
// Firefox reports a load stopped by navigation, a stop or a page script as aborted.
const abortedError = 'NS_BINDING_ABORTED';
// Firefox resource types under the names the DevTools network panel and the Chrome build use.
const resourceTypes = new Map([
  ['main_frame', 'Document'],
  ['sub_frame', 'Document'],
  ['stylesheet', 'Stylesheet'],
  ['script', 'Script'],
  ['image', 'Image'],
  ['imageset', 'Image'],
  ['font', 'Font'],
  ['media', 'Media'],
  ['xmlhttprequest', 'XHR'],
  ['websocket', 'WebSocket'],
  ['beacon', 'Ping'],
  ['ping', 'Ping'],
  ['csp_report', 'CSPViolationReport'],
]);

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

// A top-level request belongs to the page it loads. Other requests belong to the document that made them.
function documentOrigin({ type, url, documentUrl }) {
  return originOf(type === 'main_frame' ? url : documentUrl);
}

function statusText(statusLine) {
  // A status line reads "HTTP/1.1 404 Not Found". HTTP/2 lines may have no reason phrase.
  const [, , ...words] = String(statusLine ?? '').split(' ');
  return words.join(' ').trim();
}

function contentType(headers = []) {
  const header = headers.find(({ name }) => name.toLowerCase() === 'content-type');
  return header?.value?.split(';')[0].trim();
}

function started(state, details) {
  const origin = documentOrigin(details);
  if (!origin) return;
  const { requestId, timeStamp } = details;
  const previous = state.redirects.get(requestId);
  state.redirects.delete(requestId);
  const entry = trackRequest(
    state,
    {
      origin,
      url: details.url,
      method: details.method ?? 'GET',
      type: resourceTypes.get(details.type) ?? 'Other',
    },
    { startedAt: timeStamp ?? state.startedAt, previous, navigation: details.type === 'main_frame' },
  );
  state.requests.set(requestId, { entry, startedAt: timeStamp });
  // Requests that never finish, such as long polls, must not keep the map growing.
  if (state.requests.size > maxEntries) state.requests.delete(state.requests.keys().next().value);
  return entry;
}

function respond({ entry }, details) {
  if (Number.isInteger(details.statusCode)) entry.status = details.statusCode;
  const text = statusText(details.statusLine);
  if (text) entry.statusText = clip(text, maxUrlLength);
  if (details.statusLine) requestMetadata(entry).httpVersion = details.statusLine.split(' ', 1)[0];
  const mimeType = contentType(details.responseHeaders);
  if (mimeType) entry.mimeType = clip(mimeType, maxUrlLength);
}

function finish(state, details) {
  const request = state.requests.get(details.requestId);
  if (!request) return undefined;
  state.requests.delete(details.requestId);
  respond(request, details);
  // The terminal event also reports headers if Firefox skipped the earlier headers event.
  if (details.responseHeaders && !request.entry.details?.responseHeaders) {
    responseHeaders(request, details.responseHeaders);
  }
  const elapsed = details.timeStamp - request.startedAt;
  const meta = requestMetadata(request.entry);
  meta.complete = true;
  if (elapsed >= 0) {
    request.entry.durationMs = Math.round(elapsed);
    meta.timing.totalMs = elapsed;
  }
  noteInterval(meta, 'receiveMs', { first: request.receivedAt, last: details.timeStamp });
  return request;
}

function failed(state, details) {
  const request = finish(state, details);
  if (!request) return;
  const error = String(details.error ?? 'failed');
  request.entry.failed = error === abortedError ? 'canceled' : clip(error, maxUrlLength);
  const requestDetails = request.entry.details;
  if (requestDetails?.responseBody?.unavailable === 'pending')
    requestDetails.responseBody = unavailableBody('request failed');
}

function noteInterval(meta, phase, { first, last }) {
  if (last >= first) meta.timing[phase] = last - first;
}

function sent(state, { requestId, timeStamp, requestHeaders: headers }) {
  const request = state.requests.get(requestId);
  if (!request) return;
  request.sentAt = timeStamp;
  requestHeaders(request, headers);
}

function received(state, { requestId, timeStamp, responseHeaders: headers }) {
  const request = state.requests.get(requestId);
  if (!request) return;
  request.receivedAt = timeStamp;
  noteInterval(requestMetadata(request.entry), 'waitMs', { first: request.sentAt, last: timeStamp });
  responseHeaders(request, headers);
}

function requestRoute(state, details, entry) {
  const rule = state.routes?.match({
    url: details.url,
    method: entry.method,
    type: entry.type.toLowerCase(),
  });
  if (rule?.action === 'block') {
    entry.route = appliedRoute(rule);
    return { cancel: true };
  }
  return rule;
}

function beforeRequest(webRequest, state, details) {
  const entry = started(state, details);
  if (!entry) return;
  const rule = requestRoute(state, details, entry);
  if (rule?.cancel) return rule;
  watchRequestDetails(webRequest, state, { ...details, entry });
  if (rule) state.requests.get(details.requestId).route = rule;
}

function replacementHeaders(state, details) {
  const request = state.requests.get(details.requestId);
  const rule = request?.route;
  const replace =
    request?.filtered &&
    rule &&
    state.routes?.match({
      url: details.url,
      method: request.entry.method,
      type: request.entry.type.toLowerCase(),
    }) === rule;
  if (!replace || !canReplaceBody(request.entry.method, details.statusCode)) return undefined;
  const headers = amendedHeaders(details.responseHeaders ?? [], rule.response.headers);
  request.replacement = rule.response.bytes;
  request.entry.route = appliedRoute(rule, details.statusCode);
  return headers;
}

function headersReceived(state, details) {
  const headers = replacementHeaders(state, details);
  received(state, headers ? { ...details, responseHeaders: headers } : details);
  if (headers) return { responseHeaders: headers };
}

function redirected(state, details) {
  const request = finish(state, details);
  if (!request) return;
  if (details.redirectUrl) requestMetadata(request.entry).redirectUrl = redactUrl(details.redirectUrl);
  if (request.entry.details?.responseBody?.unavailable === 'pending')
    request.entry.details.responseBody = unavailableBody('browser did not expose redirect response body');
  state.redirects.set(details.requestId, request);
  // A redirect may lead to a destination the extension is unable to observe.
  if (state.redirects.size > maxEntries) state.redirects.delete(state.redirects.keys().next().value);
}

// Record the tab's requests that this extension may observe. Firefox reports a request only when the
// extension has host access to its URL and to the page that made it. Returns a function that stops.
export function watchRequests(api, { tabId, state }) {
  const filter = { urls: ['<all_urls>'], tabId };
  const { webRequest } = api;
  const listeners = [
    [webRequest.onBeforeRequest, (details) => beforeRequest(webRequest, state, details), ['blocking', 'requestBody']],
    [webRequest.onBeforeSendHeaders, (details) => sent(state, details), ['requestHeaders']],
    [webRequest.onHeadersReceived, (details) => headersReceived(state, details), ['blocking', 'responseHeaders']],
    // A redirect ends this entry. Firefox then reports the next request with the same ID.
    [webRequest.onBeforeRedirect, (details) => redirected(state, details), ['responseHeaders']],
    [webRequest.onCompleted, (details) => finish(state, details), ['responseHeaders']],
    [webRequest.onErrorOccurred, (details) => failed(state, details)],
  ];
  state.redirects = new Map();
  state.filters = new Set();
  const registered = [];
  const stop = () => {
    closeFilters(state);
    for (const [event, listener] of registered) event.removeListener(listener);
  };
  try {
    for (const [event, listener, extra] of listeners) {
      if (extra) event.addListener(listener, filter, extra);
      else event.addListener(listener, filter);
      registered.push([event, listener]);
    }
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

function closeFilters(state) {
  for (const stream of state.filters) {
    try {
      stream.disconnect();
    } catch {
      /* Firefox may already have closed the stream. */
    }
  }
  state.filters.clear();
}
