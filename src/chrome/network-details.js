import { headerValue, redactHeaders, unavailableBody } from '../core/network-details.js';
import { recordBody } from '../core/network-records.js';

export function describeRequest(state, request, event) {
  if (!state.detailed || !event.request.headers) return;
  const { headers, postData, hasPostData } = event.request;
  request.entry.details = {
    requestHeaders: redactHeaders(headers, request.entry.url),
  };
  const contentType = headerValue(headers, 'content-type');
  recordBody(request.entry, 'requestBody', { body: postData, contentType });
  if (hasPostData && postData === undefined) {
    const { requestId } = event;
    request.entry.details.requestBody = unavailableBody('pending');
    return state.lease.send('Network.getRequestPostData', { requestId }).then(
      ({ postData: body }) => recordBody(request.entry, 'requestBody', { body, contentType }),
      () => {
        request.entry.details.requestBody = unavailableBody('browser did not return request data');
      },
    );
  }
}

export function describeResponse({ entry }, response) {
  const { details } = entry;
  if (!details || !response.headers) return;
  details.responseHeaders = redactHeaders(response.headers, entry.url);
  details.responseBody = unavailableBody('pending');
}

export async function readResponseBody(send, { entry }, requestId) {
  const { details } = entry;
  if (!details?.responseHeaders) return;
  const mime = headerValue(details.responseHeaders, 'content-type') ?? entry.mimeType;
  try {
    const { body, base64Encoded } = await send('Network.getResponseBody', { requestId });
    // Bytes that are not text cannot be checked for keys or tokens, so they are never retained.
    if (base64Encoded) details.responseBody = unavailableBody('binary response cannot be redacted');
    else recordBody(entry, 'responseBody', { body, contentType: mime });
  } catch {
    details.responseBody = unavailableBody('browser did not retain the response body');
  }
}
