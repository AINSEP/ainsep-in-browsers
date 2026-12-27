import assert from 'node:assert/strict';
import test from 'node:test';
import { describeRequest, describeResponse, readResponseBody } from '../../../src/chrome/network-details.js';

const origin = 'https://fixture.test';
const headers = { 'Content-Type': 'application/json' };

test('look up post bytes when omitted from the request event and handle missing bodies', async () => {
  const request = { entry: { origin, mimeType: 'application/json' } };
  const event = { requestId: 'browser-id', request: { headers, url: origin + '/post', hasPostData: true } };
  const state = {
    detailed: true,
    lease: {
      send: async (method, params) => {
        assert.equal(method, 'Network.getRequestPostData');
        assert.deepEqual(params, { requestId: 'browser-id' });
        return { postData: '{"fixture":"ok"}' };
      },
    },
  };
  describeRequest(state, request, { request: { url: origin + '/post' } });
  assert.equal(request.entry.details, undefined);
  describeRequest(state, request, event);
  assert.deepEqual(request.entry.details.requestBody, { unavailable: 'pending' });
  await Promise.resolve();
  assert.deepEqual(request.entry.details.requestBody, { format: 'json', body: { fixture: 'ok' } });
  state.lease.send = async () => {
    throw new Error('Unavailable');
  };
  describeRequest(state, request, event);
  await Promise.resolve();
  assert.deepEqual(request.entry.details.requestBody, { unavailable: 'browser did not return request data' });

  describeResponse(request, {});
  await readResponseBody(() => assert.fail('There were no headers'), request, 'missing');
  describeResponse(request, { headers: {} });
  await readResponseBody(async () => ({ body: 'e30=', base64Encoded: true }), request, 'binary');
  assert.deepEqual(request.entry.details.responseBody, { unavailable: 'binary response cannot be redacted' });
  await readResponseBody(
    async () => {
      throw new Error('Unavailable');
    },
    request,
    'failed',
  );
  assert.deepEqual(request.entry.details.responseBody, { unavailable: 'browser did not retain the response body' });
});
