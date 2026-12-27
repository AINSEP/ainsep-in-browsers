import { recordBody, recordHeaders } from '../core/network-records.js';
import { headerValue, maxBodyBytes, redactHeaders, unavailableBody } from '../core/network-details.js';

function headerObject(headers = []) {
  const result = Object.create(null);
  const names = new Map();
  for (const { name, value } of headers) {
    const key = name.toLowerCase();
    if (!names.has(key)) names.set(key, name);
    const first = names.get(key);
    result[first] = first in result ? `${result[first]}, ${value}` : value;
  }
  return result;
}

function writeResponseBody(request, body) {
  const { details } = request.entry;
  // Firefox can deliver the stream callbacks before its background header event.
  if (!details.responseHeaders) {
    request.responseBody = body;
    return;
  }
  const contentType = headerValue(details.responseHeaders, 'content-type');
  recordBody(request.entry, 'responseBody', { body, contentType });
}

function replaceStream(filter, request, filters) {
  const bytes = request.replacement;
  try {
    if (bytes.length) filter.write(bytes);
    filter.close();
  } catch {
    request.entry.details.responseBody = unavailableBody('browser rejected the response replacement');
    try {
      filter.disconnect();
    } catch {
      // Firefox can invalidate the response filter before reporting its terminal error.
    }
    return;
  } finally {
    filters.delete(filter);
  }
  writeResponseBody(request, new TextDecoder().decode(bytes));
}

function watchBody(filter, request, filters) {
  filters.add(filter);
  request.filtered = true;
  const { entry } = request;
  const decoder = new TextDecoder();
  let body = '';
  let bytes = 0;
  filter.ondata = ({ data }) => {
    if (request.replacement) {
      replaceStream(filter, request, filters);
      return;
    }
    filter.write(data);
    bytes += data.byteLength;
    if (bytes > maxBodyBytes) {
      entry.details.responseBody = unavailableBody('exceeds the largest retained body');
      filters.delete(filter);
      filter.disconnect();
      return;
    }
    body += decoder.decode(data, { stream: true });
  };
  filter.onstop = () => {
    if (request.replacement) {
      replaceStream(filter, request, filters);
      return;
    }
    filters.delete(filter);
    filter.close();
    writeResponseBody(request, body + decoder.decode());
  };
  filter.onerror = () => {
    filters.delete(filter);
    entry.details.responseBody = unavailableBody('response stream ended without a body');
  };
}

export function watchRequestDetails(webRequest, state, { entry, requestId, requestBody }) {
  if (!state.detailed) return;
  entry.details = { responseBody: unavailableBody('pending') };
  const request = state.requests.get(requestId);
  request.requestBody = requestBody;
  try {
    watchBody(webRequest.filterResponseData(requestId), request, state.filters);
  } catch {
    entry.details.responseBody = unavailableBody('response stream is unavailable');
  }
}

export function requestHeaders(request, headers) {
  if (!request) return;
  if (headers) recordHeaders(request.entry, 'requestHeaders', headers);
  if (!request.entry.details) return;
  const {
    entry: { details },
    requestBody,
  } = request;
  delete request.requestBody;
  const raw = headerObject(headers);
  details.requestHeaders = redactHeaders(raw, request.entry.url);
  // Skip an upload too large to retain before allocating its decoded text.
  if (requestBodyBytes(requestBody) > maxBodyBytes) {
    details.requestBody = unavailableBody('exceeds the largest retained body');
    return;
  }
  const body = readRequestBytes(requestBody?.raw);
  const form =
    requestBody?.formData &&
    new URLSearchParams(
      Object.entries(requestBody.formData).flatMap(([name, values]) => values.map((value) => [name, value])),
    );
  recordBody(request.entry, 'requestBody', {
    body: form?.toString() ?? body,
    contentType: form ? 'application/x-www-form-urlencoded' : headerValue(raw, 'content-type'),
  });
}

function readRequestBytes(parts) {
  if (!parts || parts.some(({ bytes }) => !bytes)) return undefined;
  const decoder = new TextDecoder();
  return parts.map(({ bytes }) => decoder.decode(bytes, { stream: true })).join('') + decoder.decode();
}

export function responseHeaders(request, headers) {
  if (!request) return;
  if (headers) recordHeaders(request.entry, 'responseHeaders', headers);
  const { entry } = request;
  const { details } = entry;
  if (!details) return;
  details.responseHeaders = redactHeaders(headerObject(headers), entry.url);
  if (request.responseBody !== undefined) {
    writeResponseBody(request, request.responseBody);
    delete request.responseBody;
  }
}

function requestBodyBytes(body) {
  return body?.raw?.reduce((total, part) => total + (part.bytes?.byteLength ?? 0), 0);
}
