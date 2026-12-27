import { ainsepVersion } from '../protocol/tools.js';
import { headerValue } from './network-details.js';

// HAR uses -1 when a size or timing phase is not available.
const unknown = -1;

function parameters(pairs) {
  return Array.from(pairs, ([name, value]) => ({ name, value }));
}

function queryString(url) {
  try {
    return parameters(new URL(url).searchParams);
  } catch {
    return [];
  }
}

function postData({ requestBody, requestHeaders }) {
  const { format, body } = requestBody;
  if (format === 'form') {
    return {
      mimeType: headerValue(requestHeaders, 'content-type') ?? 'application/x-www-form-urlencoded',
      params: parameters(body),
    };
  }
  if (format === 'json') {
    return {
      mimeType: headerValue(requestHeaders, 'content-type') ?? 'application/json',
      text: JSON.stringify(body),
    };
  }
  // A text body is only captured for a request that declared a text content type.
  if (format === 'text') return { mimeType: headerValue(requestHeaders, 'content-type'), text: body };
  return undefined;
}

function declaredSize(headers) {
  const value = headerValue(headers, 'content-length');
  if (value === undefined || value.trim() === '') return unknown;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : unknown;
}

function requestData(entry) {
  return {
    method: entry.method,
    url: entry.url,
    httpVersion: entry.httpVersion ?? '',
    headers: entry.requestHeaders ?? [],
    queryString: queryString(entry.url),
    cookies: [],
    headersSize: unknown,
    bodySize: declaredSize(entry.requestHeaders),
    postData: postData(entry),
  };
}

function contentData({ responseBody, responseHeaders, mimeType }) {
  const { format, body } = responseBody;
  const size = headerValue(responseHeaders, 'content-encoding') ? unknown : declaredSize(responseHeaders);
  const content = { size, mimeType: mimeType ?? headerValue(responseHeaders, 'content-type') ?? '' };
  if (format === 'json') return { ...content, text: JSON.stringify(body) };
  if (format === 'form') return { ...content, text: new URLSearchParams(body).toString() };
  if (format === 'text') return { ...content, text: body };
  return content;
}

function responseData(entry) {
  return {
    // No HTTP status exists for a failed or unfinished request.
    status: entry.status ?? 0,
    statusText: entry.statusText ?? '',
    httpVersion: entry.httpVersion ?? '',
    headers: entry.responseHeaders ?? [],
    cookies: [],
    content: contentData(entry),
    redirectURL: entry.redirectUrl,
    headersSize: unknown,
    bodySize: declaredSize(entry.responseHeaders),
    ...(entry.transferBytes !== undefined && { _transferSize: entry.transferBytes }),
  };
}

function entryTimings({ dnsMs, connectMs, sendMs, waitMs, receiveMs, sslMs, totalMs }) {
  const phases = { dns: dnsMs, connect: connectMs, send: sendMs, wait: waitMs, receive: receiveMs };
  const knownTime = Object.values(phases).reduce((sum, value) => sum + (value ?? 0), 0);
  // Browser total can include queueing. HAR includes TLS in connect, so SSL stays outside the sum.
  const blocked = totalMs === null ? unknown : Math.max(0, totalMs - knownTime);
  const timings = Object.fromEntries(Object.entries(phases).map(([name, value]) => [name, value ?? unknown]));
  return { time: knownTime + Math.max(0, blocked), timings: { ...timings, blocked, ssl: sslMs ?? unknown } };
}

function harEntry(entry) {
  return {
    startedDateTime: entry.timing.startedAt,
    ...(entry.page && { pageref: entry.page.id }),
    ...entryTimings(entry.timing),
    request: requestData(entry),
    response: responseData(entry),
    cache: {},
    _requestId: entry.requestId,
    _redacted: entry.redacted,
    _omissions: entry.omissions,
    _source: entry.type,
    ...(entry.redirectFrom && { _redirectFrom: entry.redirectFrom }),
  };
}

export function serializeHar(records) {
  const pages = new Map();
  for (const { page } of records) if (page) pages.set(page.id, page);
  return {
    log: {
      version: '1.2',
      creator: { name: 'AINSEP', version: ainsepVersion },
      pages: [...pages.values()],
      entries: records.map(harEntry),
    },
  };
}
