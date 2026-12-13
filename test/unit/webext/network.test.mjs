import assert from 'node:assert/strict';
import test from 'node:test';
import { observeNetwork } from '../../../src/webext/network.js';

function event() {
  return { addListener: test.mock.fn(), removeListener: test.mock.fn() };
}

test('network observation counts pending requests, including redirects, and removes listeners', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 100 });
  const webRequest = { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  const tracker = observeNetwork({ webRequest }, 7);
  assert.deepEqual(tracker.read(), { pending: 0, changedAt: 100 });
  for (const { addListener } of Object.values(webRequest)) {
    assert.deepEqual(addListener.mock.calls[0].arguments[1], { tabId: 7, urls: ['<all_urls>'] });
  }
  const [begin] = webRequest.onBeforeRequest.addListener.mock.calls[0].arguments;
  const [complete] = webRequest.onCompleted.addListener.mock.calls[0].arguments;
  const [fail] = webRequest.onErrorOccurred.addListener.mock.calls[0].arguments;
  t.mock.timers.tick(10);
  begin({ requestId: 'a' });
  begin({ requestId: 'b' });
  assert.deepEqual(tracker.read(), { pending: 2, changedAt: 110 });
  t.mock.timers.tick(5);
  begin({ requestId: 'b' });
  assert.deepEqual(
    tracker.read(),
    { pending: 2, changedAt: 115 },
    'a redirect refreshes the clock without adding a request',
  );
  t.mock.timers.tick(5);
  complete({ requestId: 'unobserved' });
  assert.deepEqual(tracker.read(), { pending: 2, changedAt: 115 });
  complete({ requestId: 'a' });
  fail({ requestId: 'b' });
  assert.deepEqual(tracker.read(), { pending: 0, changedAt: 120 });
  tracker.stop();
  for (const { addListener, removeListener } of Object.values(webRequest)) {
    assert.equal(removeListener.mock.calls[0].arguments[0], addListener.mock.calls[0].arguments[0]);
  }
});

test('partial request observation rolls back the first listener on registration failure', () => {
  const webRequest = { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  webRequest.onCompleted.addListener.mock.mockImplementation(() => {
    throw new Error('unavailable');
  });
  assert.throws(() => observeNetwork({ webRequest }, 7), /unavailable/);
  assert.equal(
    webRequest.onBeforeRequest.removeListener.mock.calls[0].arguments[0],
    webRequest.onBeforeRequest.addListener.mock.calls[0].arguments[0],
  );
});
