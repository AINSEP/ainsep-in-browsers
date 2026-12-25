import { headerValue, redactBody, redactHeaders, unavailableBody } from '../core/network-details.js';

export function describeRequest(state, request, event) {
  if (!state.detailed || !event.request.headers) return;
  const { headers, postData, hasPostData } = event.request;
  request.entry.details = {
    requestHeaders: redactHeaders(headers, request.entry.url),
    requestBody: redactBody(postData, headerValue(headers, 'content-type')),
  };
  if (hasPostData && postData === undefined) {
    const { requestId } = event;
    request.entry.details.requestBody = unavailableBody('pending');
    return state.lease.send('Network.getRequestPostData', { requestId }).then(
      ({ postData: body }) => {
        request.entry.details.requestBody = redactBody(body, headerValue(headers, 'content-type'));
      },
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
    details.responseBody = base64Encoded ? unavailableBody('binary response') : redactBody(body, mime);
  } catch {
    details.responseBody = unavailableBody('browser did not retain the response body');
  }
}
