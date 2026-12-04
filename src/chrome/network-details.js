import { headerValue, redactBody, redactHeaders, unavailableBody } from '../core/network-details.js';

export function describeRequest(state, request, event) {
  if (!state.detailed || !event.request.headers || !event.request.url.startsWith(`${request.entry.origin}/`)) return;
  const { headers, postData, hasPostData } = event.request;
  request.entry.details = {
    requestHeaders: redactHeaders(headers),
    requestBody: redactBody(postData, headerValue(headers, 'content-type')),
  };
  if (hasPostData && postData === undefined) {
    const { requestId } = event;
    request.entry.details.requestBody = unavailableBody('pending');
    void state.lease.send('Network.getRequestPostData', { requestId }).then(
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
  details.responseHeaders = redactHeaders(response.headers);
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

export async function enableNetworkDetails(state) {
  // Chrome applies the default body buffers when the Network domain is enabled without a size override.
  await state.lease.send('Network.enable');
  state.detailed = true;
}
