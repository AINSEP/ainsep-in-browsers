import assert from 'node:assert/strict';
import test from 'node:test';
import { onPageLoadFailed } from '../../../src/webext/load-failures.js';

const tabId = 7;
const url = 'https://nosuch.test/';

function watchFailures() {
  const listeners = {};
  const event = (name) => ({ addListener: (listener) => (listeners[name] = listener) });
  const names = ['onCommitted', 'onErrorOccurred', 'onDOMContentLoaded'];
  const failures = [];
  const api = {
    webNavigation: Object.fromEntries(names.map((name) => [name, event(name)])),
    tabs: { onRemoved: event('onRemoved') },
  };
  onPageLoadFailed(api, (failure) => failures.push(failure));
  return { ...listeners, failures };
}

test('Chrome main-frame failures name the network error and the error page', () => {
  const { onErrorOccurred, failures } = watchFailures();
  const failed = { tabId, frameId: 0, documentId: 'error-page', url, error: 'net::ERR_NAME_NOT_RESOLVED' };
  onErrorOccurred({ ...failed, frameId: 3 });
  onErrorOccurred({ ...failed, error: 'net::ERR_ABORTED' });
  onErrorOccurred({ ...failed, error: 'Error code 2152398850' });
  assert.deepEqual(failures, [], 'frames, cancelled loads and numeric codes do not describe a main error page');
  onErrorOccurred(failed);
  assert.deepEqual(failures, [{ tabId, documentId: 'error-page', reason: 'net::ERR_NAME_NOT_RESOLVED' }]);
});

test('a committed Chrome page that breaks off while loading stays usable', () => {
  const { onCommitted, onErrorOccurred, onRemoved, failures } = watchFailures();
  const broken = { tabId, frameId: 0, documentId: 'page', url, error: 'net::ERR_CONTENT_LENGTH_MISMATCH' };
  onCommitted({ tabId, frameId: 0, documentId: 'page', url });
  onCommitted({ tabId, frameId: 2, documentId: 'frame', url });
  onErrorOccurred(broken);
  assert.deepEqual(failures, []);
  onRemoved(tabId);
  onErrorOccurred(broken);
  assert.equal(failures.length, 1, 'a closed tab forgets its committed document');
});

test('Firefox error pages name the reason from their own address', () => {
  const { onCommitted, onDOMContentLoaded, failures } = watchFailures();
  const page = { tabId, frameId: 0, documentId: 'error-page' };
  onCommitted({ ...page, url });
  onDOMContentLoaded({ ...page, url });
  onDOMContentLoaded({ ...page, frameId: 4, url: 'about:neterror?e=dnsNotFound' });
  assert.deepEqual(failures, [], 'ordinary pages and frames do not report a failure');
  onDOMContentLoaded({ ...page, url: 'about:neterror?e=dnsNotFound&u=https%3A//nosuch.test/' });
  onDOMContentLoaded({ ...page, url: 'about:certerror?u=https%3A//nosuch.test/' });
  assert.deepEqual(failures, [
    { tabId, documentId: 'error-page', reason: 'dnsNotFound' },
    { tabId, documentId: 'error-page', reason: 'unknown error' },
  ]);
});
