import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivity, maxEntries } from '../../../src/core/activity-log.js';
import { requestMetadata, retainedRequests, trackRequest } from '../../../src/core/network-records.js';
import {
  addExtra,
  allowExtra,
  finishTiming,
  noteRedirect,
  responseTiming,
} from '../../../src/chrome/network-events.js';

function tracker() {
  let sequence = 0;
  const state = { ...createActivity(0), newId: () => String(++sequence), extraHeaders: new Map() };
  const add = (previous, details = undefined) => {
    const entry = trackRequest(
      state,
      { origin: 'https://fixture.test', url: 'https://fixture.test/path', method: 'GET', type: 'Fetch' },
      { startedAt: 0, previous },
    );
    entry.details = details;
    return { entry, startedAt: 10 };
  };
  return { state, add };
}

test('out-of-order Chrome headers attach to the right redirect hop and retain private duplicate names', async () => {
  const { state, add } = tracker();
  const first = add(undefined, {});
  const second = add(first);
  const requestId = 'reused-by-chrome';
  addExtra(state, 'request', {
    requestId,
    headers: { Cookie: 'one\ntwo', 'X-Stage': 'first', ':path': '/old?token=fixture-secret' },
  });
  addExtra(state, 'response', { requestId, headers: { Location: '/next?token=secret' } });
  allowExtra(state, { requestId, entry: first.entry });
  allowExtra(state, { requestId, entry: second.entry });
  addExtra(state, 'request', { requestId, headers: { 'X-Stage': 'second' } });
  addExtra(state, 'response', { requestId, headers: { 'X-Multi': 'a\nb' } });
  assert.deepEqual(first.entry.details.requestHeaders, {
    Cookie: '[redacted]',
    'X-Stage': 'first',
    ':path': '/old?token=%5Bredacted%5D',
  });
  const records = await retainedRequests(state, {});
  assert.equal(records[0].responseHeaders[0].value, 'https://fixture.test/next?token=%5Bredacted%5D');
  assert.equal(records[0].requestHeaders.filter(({ name }) => name === 'Cookie').length, 2);
  assert.equal(records[0].requestHeaders.find(({ name }) => name === ':path').value, '/old?token=%5Bredacted%5D');
  assert.equal(records[1].responseHeaders.length, 2);
  assert.equal(records[1].redirectFrom, records[0].requestId);
});

test('network phase timing distinguishes a reused connection and retains a sanitized redirect', async () => {
  const { state, add } = tracker();
  const first = add(undefined, {});
  responseTiming(first, {
    protocol: 'h2',
    timing: {
      dnsStart: -1,
      dnsEnd: -1,
      connectStart: 2,
      connectEnd: 8,
      sslStart: 4,
      sslEnd: 8,
      sendStart: 10,
      sendEnd: 12,
      receiveHeadersStart: 30,
      receiveHeadersEnd: 32,
      requestTime: 10,
    },
  });
  finishTiming(first, 10.02);
  assert.equal(requestMetadata(first.entry).timing.receiveMs, undefined);
  finishTiming(first, 10.05);
  noteRedirect(first, { headers: { Location: '/destination?password=fixture-secret' } });
  const second = add(first);
  responseTiming(second, { timing: { receiveHeadersEnd: -1 } });
  finishTiming(second, 9);
  noteRedirect(second, {});
  const [one, two] = await retainedRequests(state, {});
  assert.equal(one.timing.dnsMs, null);
  assert.equal(one.timing.connectMs, 6);
  assert.equal(one.timing.sslMs, 4);
  assert.equal(one.timing.waitMs, 18);
  assert.ok(one.timing.receiveMs > 17);
  assert.equal(one.httpVersion, 'h2');
  assert.ok(one.redirectUrl.includes('%5Bredacted%5D'));
  assert.match(one.responseBody.unavailable, /redirect/);
  assert.equal(two.timing.totalMs, null);
  assert.equal(two.redirectUrl, '');
});

test('unmatched extra headers and their target slots preserve the existing activity retention bound', () => {
  const { state } = tracker();
  for (let index = 0; index <= maxEntries; index++) {
    addExtra(state, 'request', { requestId: 'same', headers: { 'X-Trace': String(index) } });
  }
  assert.equal(state.extraHeaders.get('same').request.events.length, maxEntries);
  for (let index = 0; index <= maxEntries; index++) {
    addExtra(state, 'response', { requestId: String(index), headers: {} });
  }
  assert.equal(state.extraHeaders.size, maxEntries);
  assert.ok(!state.extraHeaders.has('same'));
});
