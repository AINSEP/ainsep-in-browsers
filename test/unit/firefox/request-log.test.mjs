import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivity, maxEntries, readActivity } from '../../../src/core/activity-log.js';
import { maxBodyBytes } from '../../../src/core/network-details.js';
import { createRouteRules } from '../../../src/core/network-routes.js';
import { requestHeaders, responseHeaders } from '../../../src/firefox/network-details.js';
import { watchRequests } from '../../../src/firefox/request-log.js';

const tabId = 7;
const origin = 'https://fixture.test';

function eventSource() {
  const listeners = new Map();
  return {
    addListener: (listener, ...args) => listeners.set(listener, args),
    removeListener: (listener) => listeners.delete(listener),
    emit: (details) => [...listeners.keys()].forEach((listener) => listener(details)),
    registrations: () => [...listeners.values()],
  };
}

function fakeWebRequest() {
  const events = [
    'onBeforeRequest',
    'onBeforeSendHeaders',
    'onHeadersReceived',
    'onBeforeRedirect',
    'onCompleted',
    'onErrorOccurred',
  ];
  return { webRequest: Object.fromEntries(events.map((name) => [name, eventSource()])) };
}

function watch() {
  const api = fakeWebRequest();
  let serial = 0;
  const state = { ...createActivity(0), requests: new Map(), newId: () => String(++serial) };
  const stop = watchRequests(api, { tabId, state });
  const read = (query = {}) => readActivity(state, { origin, kind: 'network', ...query }).entries;
  return { api, state, stop, read, ...api.webRequest };
}

const started = (requestId, extra = {}) => ({
  requestId,
  url: `${origin}/${requestId}`,
  method: 'POST',
  type: 'xmlhttprequest',
  documentUrl: `${origin}/page`,
  timeStamp: 1000,
  ...extra,
});

test('requests are watched for the tab with response headers and stop cleanly', () => {
  const log = watch();
  const filter = { urls: ['<all_urls>'], tabId };
  assert.deepEqual(log.onBeforeRequest.registrations(), [[filter, ['blocking', 'requestBody']]]);
  assert.deepEqual(log.onBeforeRedirect.registrations(), [[filter, ['responseHeaders']]]);
  assert.deepEqual(log.onCompleted.registrations(), [[filter, ['responseHeaders']]]);
  assert.deepEqual(log.onErrorOccurred.registrations(), [[filter]]);
  log.stop();
  for (const name of [
    'onBeforeRequest',
    'onBeforeSendHeaders',
    'onHeadersReceived',
    'onBeforeRedirect',
    'onCompleted',
    'onErrorOccurred',
  ]) {
    assert.deepEqual(log[name].registrations(), []);
  }
});

test('completed requests report status, type, MIME type and duration', () => {
  const log = watch();
  log.onBeforeRequest.emit(started('api'));
  log.onCompleted.emit({
    requestId: 'api',
    statusCode: 404,
    statusLine: 'HTTP/1.1 404 Not Found',
    responseHeaders: [
      { name: 'X-Other', value: 'x' },
      { name: 'Content-Type', value: 'application/json; charset=utf-8' },
    ],
    timeStamp: 1012.4,
  });
  log.onBeforeRequest.emit(started('page', { type: 'main_frame', method: undefined, documentUrl: undefined }));
  log.onCompleted.emit({ requestId: 'page', statusCode: 200, statusLine: 'HTTP/2 200 ', timeStamp: 999 });
  log.onBeforeRequest.emit(started('font', { type: 'font' }));
  log.onCompleted.emit({ requestId: 'font', responseHeaders: [{ name: 'content-type' }], timeStamp: 1001 });
  log.onBeforeRequest.emit(started('other', { type: 'object' }));
  assert.deepEqual(log.read(), [
    {
      requestId: '1',
      url: `${origin}/api`,
      method: 'POST',
      type: 'XHR',
      status: 404,
      statusText: 'Not Found',
      mimeType: 'application/json',
      durationMs: 12,
    },
    { requestId: '2', url: `${origin}/page`, method: 'GET', type: 'Document', status: 200 },
    { requestId: '3', url: `${origin}/font`, method: 'POST', type: 'Font', durationMs: 1 },
    { requestId: '4', url: `${origin}/other`, method: 'POST', type: 'Other' },
  ]);
});

test('redirects end an entry and the next hop starts another', () => {
  const log = watch();
  log.onBeforeRequest.emit(started('moved'));
  log.onBeforeRedirect.emit({ requestId: 'moved', statusCode: 302, statusLine: 'HTTP/1.1 302 Found', timeStamp: 1005 });
  log.onBeforeRequest.emit(started('moved', { url: `${origin}/target`, timeStamp: 1006 }));
  log.onCompleted.emit({ requestId: 'moved', statusCode: 200, timeStamp: 1010 });
  const [first, second] = log.read();
  assert.notEqual(second.requestId, first.requestId);
  assert.equal(second.redirectFrom, first.requestId);
  assert.deepEqual(
    log.read().map(({ url, status, statusText, durationMs }) => ({ url, status, statusText, durationMs })),
    [
      { url: `${origin}/moved`, status: 302, statusText: 'Found', durationMs: 5 },
      { url: `${origin}/target`, status: 200, statusText: undefined, durationMs: 4 },
    ],
  );
});

test('failures are recorded and cancellations use the DevTools wording', () => {
  const log = watch();
  log.onBeforeRequest.emit(started('stopped'));
  log.onErrorOccurred.emit({ requestId: 'stopped', error: 'NS_BINDING_ABORTED', timeStamp: 1001 });
  log.onBeforeRequest.emit(started('offline'));
  log.onErrorOccurred.emit({ requestId: 'offline', error: 'NS_ERROR_OFFLINE', timeStamp: 1002 });
  log.onBeforeRequest.emit(started('unknown'));
  log.onErrorOccurred.emit({ requestId: 'unknown', timeStamp: 1003 });
  log.onErrorOccurred.emit({ requestId: 'never-started', error: 'NS_ERROR_FAILURE', timeStamp: 1004 });
  log.onCompleted.emit({ requestId: 'never-started', statusCode: 200, timeStamp: 1004 });
  assert.deepEqual(
    log.read().map(({ failed }) => failed),
    ['canceled', 'NS_ERROR_OFFLINE', 'failed'],
  );
});

test('requests made by every page of the tab are read, with long URLs whole', () => {
  const log = watch();
  log.onBeforeRequest.emit(started('third-party', { url: 'https://cdn.test/lib.js', type: 'script' }));
  log.onBeforeRequest.emit(started('elsewhere', { documentUrl: 'https://other.test/' }));
  log.onBeforeRequest.emit(started('opaque', { documentUrl: undefined }));
  log.onBeforeRequest.emit(started('long', { url: `${origin}/${'x'.repeat(2000)}` }));
  const entries = log.read();
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['Script', 'XHR', 'XHR', 'XHR'],
  );
  assert.equal(entries[0].url, 'https://cdn.test/lib.js');
  assert.equal(entries[3].url.length, origin.length + 2001, 'long URLs are kept whole');
});

test('requests that never finish do not grow the pending map without bound', () => {
  const log = watch();
  for (let index = 0; index <= maxEntries; index++) log.onBeforeRequest.emit(started(`poll-${index}`));
  assert.equal(log.state.requests.size, maxEntries);
  assert.equal(log.state.requests.has('poll-0'), false);
});

test('request details preserve response bytes while masking form fields and headers', () => {
  const log = watch();
  log.state.detailed = true;
  const writes = [];
  const filter = {
    write: (bytes) => writes.push(bytes),
    close: () => writes.push('close'),
    disconnect: () => writes.push('disconnect'),
  };
  log.api.webRequest.filterResponseData = () => filter;
  log.onBeforeRequest.emit(started('form', { requestBody: { formData: { password: ['secret'], item: ['a', 'b'] } } }));
  log.onBeforeSendHeaders.emit({ requestId: 'form', requestHeaders: [{ name: 'Cookie', value: 'secret' }] });
  log.onHeadersReceived.emit({
    requestId: 'form',
    responseHeaders: [
      { name: 'Set-Cookie', value: 'secret' },
      { name: 'Content-Type', value: 'application/json' },
    ],
  });
  const encoder = new TextEncoder();
  const body = encoder.encode('{"token":"secret","status":"é"}');
  const first = body.slice(0, -3);
  const second = body.slice(-3);
  filter.ondata({ data: first });
  filter.ondata({ data: second });
  filter.onstop();
  assert.deepEqual(writes, [first, second, 'close']);
  const [entry] = log.read({ detail: true });
  assert.deepEqual(entry.details, {
    requestHeaders: { Cookie: '[redacted]' },
    requestBody: {
      format: 'form',
      body: [
        ['password', '[redacted]'],
        ['item', 'a'],
        ['item', 'b'],
      ],
    },
    responseHeaders: { 'Set-Cookie': '[redacted]', 'Content-Type': 'application/json' },
    responseBody: { format: 'json', body: { token: '[redacted]', status: 'é' } },
  });
  const oversized = new Uint8Array(maxBodyBytes + 1);
  filter.ondata({ data: oversized });
  assert.deepEqual(writes.slice(-2), [oversized, 'disconnect']);
  assert.equal(entry.details.responseBody.unavailable, 'exceeds the largest retained body');
  filter.onerror();
  assert.equal(log.read({ detail: true })[0].details.responseBody.unavailable, 'response stream ended without a body');
  log.stop();
});

test('request details account for browser uploads, absent streams and cross-origin destinations', () => {
  const log = watch();
  log.state.detailed = true;
  log.onBeforeSendHeaders.emit({ requestId: 'unknown' });
  log.onHeadersReceived.emit({ requestId: 'unknown' });
  const headerList = [{ name: 'Content-Type', value: 'application/json' }];
  const bytes = new TextEncoder().encode('{"note":"ok"}');
  log.onBeforeRequest.emit(started('json', { requestBody: { raw: [{ bytes }] } }));
  log.onBeforeSendHeaders.emit({ requestId: 'json', requestHeaders: headerList });
  log.onBeforeRequest.emit(started('upload', { requestBody: { raw: [{ file: 'attached-file' }] } }));
  log.onBeforeSendHeaders.emit({ requestId: 'upload' });
  log.onBeforeRequest.emit(started('foreign', { url: 'https://other.test/api' }));
  log.onBeforeSendHeaders.emit({ requestId: 'foreign' });
  log.onHeadersReceived.emit({ requestId: 'foreign' });
  const [json, upload, foreign] = log.read({ detail: true });
  assert.deepEqual(json.details.requestBody, { format: 'json', body: { note: 'ok' } });
  assert.deepEqual(upload.details.requestBody, { unavailable: 'not captured' });
  assert.deepEqual(json.details.responseBody, { unavailable: 'response stream is unavailable' });
  assert.deepEqual(foreign.details, {
    requestHeaders: {},
    requestBody: { unavailable: 'not captured' },
    responseHeaders: {},
    responseBody: { unavailable: 'response stream is unavailable' },
  });
  log.stop();
});

test('Firefox pairs a filtered response with late completion headers', () => {
  const log = watch();
  log.state.detailed = true;
  const filter = { write() {}, close() {} };
  log.api.webRequest.filterResponseData = () => filter;
  log.onBeforeRequest.emit(started('late'));
  filter.ondata({ data: new TextEncoder().encode('{"result":"ok"}') });
  filter.onstop();
  assert.equal(log.read({ detail: true })[0].details.responseBody.unavailable, 'pending');
  log.onCompleted.emit({ requestId: 'late', responseHeaders: [{ name: 'Content-Type', value: 'application/json' }] });
  assert.deepEqual(log.read({ detail: true })[0].details.responseBody.body, { result: 'ok' });
  log.onBeforeRequest.emit(started('earlier'));
  const responseHeaders = [{ name: 'Content-Type', value: 'application/json' }];
  log.onHeadersReceived.emit({ requestId: 'earlier', responseHeaders });
  log.onCompleted.emit({ requestId: 'earlier', responseHeaders });
  log.stop();
});

test('detail collection drops decoded uploads and detaches pending streams on stop', () => {
  const log = watch();
  log.state.detailed = true;
  let disconnected = 0;
  log.api.webRequest.filterResponseData = () => ({
    disconnect() {
      disconnected++;
    },
  });
  log.onBeforeRequest.emit(started('post', { requestBody: { raw: [{ bytes: new ArrayBuffer(maxBodyBytes + 1) }] } }));
  log.onBeforeSendHeaders.emit({
    requestId: 'post',
    requestHeaders: [
      { name: 'X-Test', value: 'one' },
      { name: 'x-test', value: 'two' },
    ],
  });
  const { details } = log.read({ detail: true })[0];
  assert.equal(details.requestBody.unavailable, 'exceeds the largest retained body');
  assert.deepEqual(details.requestHeaders, { 'X-Test': 'one, two' });
  assert.equal(Object.hasOwn(log.state.requests.get('post'), 'requestBody'), false);
  log.stop();
  assert.equal(disconnected, 1);
});

test('Firefox reuses its observation stream when a route replaces a response', async () => {
  const log = watch();
  log.state.detailed = true;
  log.state.routes = createRouteRules(() => 'replacement');
  const url = origin + '/routed';
  log.state.routes.add({
    url,
    action: 'replaceBody',
    response: { bytes: new TextEncoder().encode('{"note":"replaced"}'), headers: [] },
  });
  const writes = [];
  let streams = 0;
  const filter = { write: (bytes) => writes.push(new TextDecoder().decode(bytes)), close: () => writes.push('close') };
  log.api.webRequest.filterResponseData = () => {
    streams++;
    return filter;
  };
  log.onBeforeRequest.emit(started('routed'));
  log.onHeadersReceived.emit({
    requestId: 'routed',
    url,
    statusCode: 202,
    timeStamp: 1005,
    responseHeaders: [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Content-Length', value: '999' },
    ],
  });
  filter.ondata({ data: new TextEncoder().encode('upstream') });
  log.onCompleted.emit({ requestId: 'routed', statusCode: 202, timeStamp: 1010 });
  assert.deepEqual(writes, ['{"note":"replaced"}', 'close']);
  assert.equal(streams, 1);
  const [entry] = log.read({ detail: true });
  assert.deepEqual(entry.route, { routeId: 'replacement', action: 'replaceBody', upstreamRequest: true, status: 202 });
  assert.equal(entry.status, 202);
  assert.deepEqual(entry.details.responseHeaders, { 'Content-Type': 'application/json' });
  assert.deepEqual(entry.details.responseBody, { format: 'json', body: { note: 'replaced' } });
  log.stop();
});

test('Firefox blocks before opening a stream and bodyless statuses keep their upstream response', () => {
  const log = watch();
  log.state.detailed = true;
  let sequence = 0;
  log.state.routes = createRouteRules(() => 'route-' + ++sequence);
  log.state.routes.add({ url: origin + '/blocked', action: 'block' });
  log.state.routes.add({
    url: origin + '/empty',
    action: 'replaceBody',
    response: { bytes: new Uint8Array(), headers: [] },
  });
  let opened = 0;
  const writes = [];
  const filter = {
    write: (bytes) => writes.push(bytes),
    close: () => writes.push('closed'),
    disconnect: () => writes.push('disconnected'),
  };
  log.api.webRequest.filterResponseData = () => {
    opened++;
    return filter;
  };
  log.onBeforeRequest.emit(started('blocked'));
  assert.equal(opened, 0);
  log.onErrorOccurred.emit({ requestId: 'blocked', error: 'NS_BINDING_ABORTED', timeStamp: 1010 });
  log.onBeforeRequest.emit(started('empty'));
  log.onHeadersReceived.emit({ requestId: 'empty', url: origin + '/empty', statusCode: 204, responseHeaders: [] });
  filter.onstop();
  log.onCompleted.emit({ requestId: 'empty', statusCode: 204, timeStamp: 1010 });
  assert.equal(opened, 1);
  assert.deepEqual(writes, ['closed']);
  assert.equal(log.read()[0].route.action, 'block');
  assert.equal(log.read()[1].route, undefined);
  log.stop();
});

test('Firefox replaces an empty upstream stream and disconnects if Firefox rejects the replacement', () => {
  const log = watch();
  log.state.detailed = true;
  log.state.routes = createRouteRules(() => 'replacement');
  log.state.routes.add({
    url: origin + '/*',
    action: 'replaceBody',
    response: {
      bytes: new TextEncoder().encode('{"replacement":true}'),
      headers: [{ name: 'Content-Type', value: 'application/json' }],
    },
  });
  const writes = [];
  let fail = false;
  const filter = {
    write(bytes) {
      if (fail) throw new Error('The stream is transitioning');
      writes.push(new TextDecoder().decode(bytes));
    },
    close: () => writes.push('closed'),
    disconnect: () => writes.push('disconnected'),
  };
  log.api.webRequest.filterResponseData = () => filter;
  for (const requestId of ['empty', 'failed']) {
    const request = started(requestId);
    log.onBeforeRequest.emit(request);
    log.onHeadersReceived.emit({ ...request, statusCode: 200 });
    filter.onstop();
    log.onCompleted.emit({ ...request, statusCode: 200 });
    fail = true;
  }
  assert.deepEqual(writes, ['{"replacement":true}', 'closed', 'disconnected']);
  const [success, failure] = log.read({ detail: true });
  assert.equal(success.details.responseBody.body.replacement, true);
  assert.match(failure.details.responseBody.unavailable, /rejected/);
  log.stop();
});

test('a Firefox route may replace a successful response with a zero-byte body', () => {
  const log = watch();
  log.state.detailed = true;
  log.state.routes = createRouteRules(() => 'empty');
  const details = started('empty');
  log.state.routes.add({ url: details.url, action: 'replaceBody', response: { bytes: new Uint8Array(), headers: [] } });
  let closed = false;
  const filter = {
    write: () => assert.fail('there are no replacement bytes'),
    close: () => {
      closed = true;
    },
  };
  log.api.webRequest.filterResponseData = () => filter;
  log.onBeforeRequest.emit(details);
  log.onHeadersReceived.emit({ ...details, statusCode: 200, responseHeaders: [] });
  filter.onstop();
  assert.equal(closed, true);
  assert.equal(log.read()[0].route.routeId, 'empty');
  log.stop();
});

test('Firefox marks unsuccessful and redirect hops without waiting for pending stream callbacks', () => {
  const log = watch();
  log.state.detailed = true;
  log.api.webRequest.filterResponseData = () => ({ disconnect() {} });
  const needsBody = started('failed');
  log.onBeforeRequest.emit(needsBody);
  log.onErrorOccurred.emit({ ...needsBody, error: 'Network failure' });
  const redirect = started('redirected');
  log.onBeforeRequest.emit(redirect);
  log.onBeforeRedirect.emit({ ...redirect, statusCode: 302, redirectUrl: origin + '/new' });
  const [failure, intermediate] = log.read({ detail: true });
  assert.equal(failure.details.responseBody.unavailable, 'request failed');
  assert.match(intermediate.details.responseBody.unavailable, /redirect/);
  log.stop();
});

test('unobserved redirect destinations use the same bound as the retained network entries', () => {
  const log = watch();
  const unknown = started('not-observed');
  log.onBeforeRedirect.emit({ ...unknown, statusCode: 302 });
  assert.equal(log.state.redirects.size, 0);
  for (let index = 0; index <= maxEntries; index++) {
    const request = started(String(index));
    log.onBeforeRequest.emit(request);
    log.onBeforeRedirect.emit({ ...request, statusCode: 302 });
  }
  assert.equal(log.state.redirects.size, maxEntries);
  assert.equal(log.state.redirects.has('0'), false);
  log.stop();
});

test('Firefox header observation tolerates orphan headers and captures a basic request without upload details', () => {
  const headers = [{ name: 'Content-Type', value: 'application/json' }];
  assert.doesNotThrow(() => requestHeaders(undefined, headers));
  assert.doesNotThrow(() => responseHeaders(undefined, headers));
  const log = watch();
  const request = started('basic');
  log.onBeforeRequest.emit(request);
  log.onBeforeSendHeaders.emit({ ...request, requestHeaders: headers });
  log.state.detailed = true;
  const [record] = log.read({ detail: true });
  assert.equal(record.details, undefined);
  log.stop();
});
