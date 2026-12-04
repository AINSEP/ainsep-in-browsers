import { maxLogReplyBytes } from '../core/activity-log.js';
import { headerValue, redactBody, redactHeaders, unavailableBody } from '../core/network-details.js';

function headerObject(headers = []) {
  return Object.fromEntries(headers.map(({ name, value }) => [name, value]));
}

function writeResponseBody(request, body) {
  const { details } = request.entry;
  // Firefox can deliver the stream callbacks before its background header event.
  if (!details.responseHeaders) {
    request.responseBody = body;
    return;
  }
  details.responseBody = redactBody(body, headerValue(details.responseHeaders, 'content-type'));
}

function watchBody(filter, request) {
  const { entry } = request;
  const decoder = new TextDecoder();
  let body = '';
  let bytes = 0;
  filter.ondata = ({ data }) => {
    filter.write(data);
    bytes += data.byteLength;
    if (bytes > maxLogReplyBytes) {
      entry.details.responseBody = unavailableBody('exceeds diagnostic reply size');
      filter.disconnect();
      return;
    }
    body += decoder.decode(data, { stream: true });
  };
  filter.onstop = () => {
    filter.close();
    writeResponseBody(request, body + decoder.decode());
  };
  filter.onerror = () => {
    entry.details.responseBody = unavailableBody('response stream ended without a body');
  };
}

export function watchRequestDetails(webRequest, state, { entry, url, requestId, requestBody }) {
  if (!state.detailed || !url.startsWith(`${entry.origin}/`)) return;
  entry.details = { responseBody: unavailableBody('pending') };
  const request = state.requests.get(requestId);
  request.requestBody = requestBody;
  try {
    watchBody(webRequest.filterResponseData(requestId), request);
  } catch {
    entry.details.responseBody = unavailableBody('response stream is unavailable');
  }
}

export function requestHeaders(request, headers) {
  if (!request?.entry.details) return;
  const {
    entry: { details },
    requestBody,
  } = request;
  const raw = headerObject(headers);
  details.requestHeaders = redactHeaders(raw);
  const body = readRequestBytes(requestBody?.raw);
  const form =
    requestBody?.formData &&
    new URLSearchParams(
      Object.entries(requestBody.formData).flatMap(([name, values]) => values.map((value) => [name, value])),
    );
  details.requestBody = redactBody(
    form?.toString() ?? body,
    form ? 'application/x-www-form-urlencoded' : headerValue(raw, 'content-type'),
  );
}

function readRequestBytes(parts) {
  if (!parts || parts.some(({ bytes }) => !bytes)) return undefined;
  const decoder = new TextDecoder();
  return parts.map(({ bytes }) => decoder.decode(bytes, { stream: true })).join('') + decoder.decode();
}

export function responseHeaders(request, headers) {
  const details = request?.entry.details;
  if (!details) return;
  details.responseHeaders = redactHeaders(headerObject(headers));
  if (request.responseBody !== undefined) {
    writeResponseBody(request, request.responseBody);
    delete request.responseBody;
  }
}
