import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivity, readActivity } from '../../../src/core/activity-log.js';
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
  const events = ['onBeforeRequest', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred'];
  return { webRequest: Object.fromEntries(events.map((name) => [name, eventSource()])) };
}

function watch() {
  const api = fakeWebRequest();
  const state = { ...createActivity(0), requests: new Map() };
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
  assert.deepEqual(log.onBeforeRequest.registrations(), [[filter]]);
  assert.deepEqual(log.onBeforeRedirect.registrations(), [[filter, ['responseHeaders']]]);
  assert.deepEqual(log.onCompleted.registrations(), [[filter, ['responseHeaders']]]);
  assert.deepEqual(log.onErrorOccurred.registrations(), [[filter]]);
  log.stop();
  for (const name of ['onBeforeRequest', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred']) {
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
      url: `${origin}/api`,
      method: 'POST',
      type: 'XHR',
      status: 404,
      statusText: 'Not Found',
      mimeType: 'application/json',
      durationMs: 12,
    },
    { url: `${origin}/page`, method: 'GET', type: 'Document', status: 200 },
    { url: `${origin}/font`, method: 'POST', type: 'Font', durationMs: 1 },
    { url: `${origin}/other`, method: 'POST', type: 'Other' },
  ]);
});

test('redirects end an entry and the next hop starts another', () => {
  const log = watch();
  log.onBeforeRequest.emit(started('moved'));
  log.onBeforeRedirect.emit({ requestId: 'moved', statusCode: 302, statusLine: 'HTTP/1.1 302 Found', timeStamp: 1005 });
  log.onBeforeRequest.emit(started('moved', { url: `${origin}/target`, timeStamp: 1006 }));
  log.onCompleted.emit({ requestId: 'moved', statusCode: 200, timeStamp: 1010 });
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

test('requests are kept by the origin of the page that made them', () => {
  const log = watch();
  log.onBeforeRequest.emit(started('third-party', { url: 'https://cdn.test/lib.js', type: 'script' }));
  log.onBeforeRequest.emit(started('elsewhere', { documentUrl: 'https://other.test/' }));
  log.onBeforeRequest.emit(started('opaque', { documentUrl: undefined }));
  log.onBeforeRequest.emit(started('long', { url: `${origin}/${'x'.repeat(2000)}` }));
  const entries = log.read();
  assert.deepEqual(
    entries.map(({ type }) => type),
    ['Script', 'XHR'],
  );
  assert.equal(entries[0].url, 'https://cdn.test/lib.js');
  assert.equal(entries[1].url.length, 1001, 'long URLs keep their start');
  assert.equal(readActivity(log.state, { origin: 'https://other.test', kind: 'network' }).entries.length, 1);
});

test('requests that never finish do not grow the pending map without bound', () => {
  const log = watch();
  for (let index = 0; index < 1001; index++) log.onBeforeRequest.emit(started(`poll-${index}`));
  assert.equal(log.state.requests.size, 1000);
  assert.equal(log.state.requests.has('poll-0'), false);
});
