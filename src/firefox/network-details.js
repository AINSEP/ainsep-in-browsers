import { maxLogReplyBytes } from '../core/activity-log.js';
import { headerValue, redactBody, redactHeaders, unavailableBody } from '../core/network-details.js';

function headerObject(headers = []) {
  return Object.fromEntries(headers.map(({ name, value }) => [name, value]));
}

function writeResponseBody(entry, body) {
  const mime = headerValue(entry.details.responseHeaders ?? {}, 'content-type');
  entry.details.responseBody = redactBody(body, mime);
}

function watchBody(filter, entry) {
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
    writeResponseBody(entry, body + decoder.decode());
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
    watchBody(webRequest.filterResponseData(requestId), entry);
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
  if (request?.entry.details) request.entry.details.responseHeaders = redactHeaders(headerObject(headers));
}
