import assert from 'node:assert/strict';
import test from 'node:test';
import { observeNetwork } from '../../../src/webext/network.js';

function event() {
  const addListener = test.mock.fn();
  return {
    addListener,
    removeListener: test.mock.fn(),
    emit: (details) => addListener.mock.calls[0]?.arguments[0](details),
  };
}

function requestEvents() {
  return {
    onBeforeRequest: event(),
    onHeadersReceived: event(),
    onBeforeRedirect: event(),
    onCompleted: event(),
    onErrorOccurred: event(),
  };
}

const listener = ({ addListener }) => addListener.mock.calls[0].arguments[0];

test('network observation counts pending requests, including redirects, and removes listeners', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  const webRequest = requestEvents();
  const tracker = observeNetwork({ webRequest }, 7);
  assert.deepEqual(tracker.read(), { pending: 0, streams: 0, changedAt: 100 });
  for (const { addListener } of Object.values(webRequest)) {
    assert.deepEqual(addListener.mock.calls[0].arguments[1], { tabId: 7, urls: ['<all_urls>'] });
  }
  const [begin] = webRequest.onBeforeRequest.addListener.mock.calls[0].arguments;
  const [complete] = webRequest.onCompleted.addListener.mock.calls[0].arguments;
  const [fail] = webRequest.onErrorOccurred.addListener.mock.calls[0].arguments;
  t.mock.timers.tick(10);
  begin({ requestId: 'a' });
  begin({ requestId: 'b' });
  assert.deepEqual(tracker.read(), { pending: 2, streams: 0, changedAt: 110 });
  t.mock.timers.tick(5);
  listener(webRequest.onBeforeRedirect)({ requestId: 'b', redirectUrl: 'https://example.test/next' });
  begin({ requestId: 'b' });
  assert.deepEqual(
    tracker.read(),
    { pending: 2, streams: 0, changedAt: 115 },
    'a redirect refreshes the clock without adding a request',
  );
  t.mock.timers.tick(5);
  complete({ requestId: 'unobserved' });
  assert.deepEqual(tracker.read(), { pending: 2, streams: 0, changedAt: 115 });
  complete({ requestId: 'a' });
  fail({ requestId: 'b' });
  assert.deepEqual(tracker.read(), { pending: 0, streams: 0, changedAt: 120 });
  tracker.stop();
  for (const { addListener, removeListener } of Object.values(webRequest)) {
    assert.equal(removeListener.mock.calls[0].arguments[0], addListener.mock.calls[0].arguments[0]);
  }
});

test('a redirect that is the last observable event does not leave a pending request or stream', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  const webRequest = requestEvents();
  const tracker = observeNetwork({ webRequest }, 7);
  listener(webRequest.onBeforeRequest)({ requestId: 'request' });
  t.mock.timers.tick(10);
  // WebExtensions report onBeforeRedirect as the final event for a redirect to data:.
  webRequest.onBeforeRedirect.emit({ requestId: 'request', redirectUrl: 'data:text/plain,fixture' });
  assert.deepEqual(tracker.read(), { pending: 0, streams: 0, changedAt: 110 });
  t.mock.timers.tick(5000);
  assert.deepEqual(tracker.read(), { pending: 0, streams: 0, changedAt: 110 });
  tracker.stop();
});

test('open streams are counted apart from requests the page still needs', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  const webRequest = requestEvents();
  const tracker = observeNetwork({ webRequest }, 7);
  const begin = listener(webRequest.onBeforeRequest);
  const headers = listener(webRequest.onHeadersReceived);
  const complete = listener(webRequest.onCompleted);
  assert.deepEqual(webRequest.onHeadersReceived.addListener.mock.calls[0].arguments[2], ['responseHeaders']);
  const respond = (requestId, value) => headers({ requestId, responseHeaders: [{ name: 'Content-Type', value }] });
  begin({ requestId: 'socket', type: 'websocket' });
  begin({ requestId: 'events', type: 'xmlhttprequest' });
  begin({ requestId: 'page', type: 'xmlhttprequest' });
  headers({ requestId: 'page' });
  respond('page', 'text/html');
  respond('events', 'text/event-stream; charset=utf-8');
  respond('unobserved', 'text/event-stream');
  assert.deepEqual(tracker.read(), { pending: 1, streams: 2, changedAt: 100 });
  t.mock.timers.tick(4999);
  assert.equal(tracker.read().pending, 1, 'a slow reply still counts');
  t.mock.timers.tick(1);
  assert.deepEqual(tracker.read(), { pending: 0, streams: 3, changedAt: 100 }, 'a long poll stops counting');
  complete({ requestId: 'page' });
  assert.deepEqual(tracker.read(), { pending: 0, streams: 2, changedAt: 5100 });
});

test('partial request observation rolls back the first listener on registration failure', () => {
  const webRequest = requestEvents();
  webRequest.onCompleted.addListener.mock.mockImplementation(() => {
    throw new Error('unavailable');
  });
  assert.throws(() => observeNetwork({ webRequest }, 7), /unavailable/);
  assert.equal(
    webRequest.onBeforeRequest.removeListener.mock.calls[0].arguments[0],
    webRequest.onBeforeRequest.addListener.mock.calls[0].arguments[0],
  );
});
