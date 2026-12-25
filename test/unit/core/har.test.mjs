import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivity, readActivity } from '../../../src/core/activity-log.js';
import { serializeHar } from '../../../src/core/har.js';
import {
  recordHeaders,
  requestMetadata,
  retainedRequests,
  trackBody,
  trackRequest,
} from '../../../src/core/network-records.js';

test('request records preserve redirect identity and wait for an already-started body read', async () => {
  let id = 0;
  const state = { ...createActivity(2000), newId: () => String(++id) };
  const origin = 'https://fixture.test';
  const first = trackRequest(
    state,
    { origin, url: origin + '/old?token=hidden', method: 'POST', status: 307, type: 'Fetch' },
    { startedAt: 2000 },
  );
  const next = trackRequest(
    state,
    { origin, url: origin + '/new?item=a&item=b', method: 'POST', status: 200, type: 'Fetch' },
    { startedAt: 2060, previous: { entry: first } },
  );
  recordHeaders(first, 'responseHeaders', [{ name: 'Location', value: '/new?password=hidden' }]);
  recordHeaders(next, 'requestHeaders', [
    { name: 'Cookie', value: 'hidden' },
    { name: 'X-List', value: 'a' },
    { name: 'X-List', value: 'b' },
  ]);
  next.details = {
    requestBody: {
      format: 'form',
      body: [
        ['item', 'a'],
        ['item', 'b'],
      ],
    },
  };
  const body = Promise.withResolvers();
  trackBody(next, body.promise);
  const reading = retainedRequests(state, {});
  next.details.responseBody = { format: 'json', body: { ok: true } };
  body.resolve();
  const meta = requestMetadata(next);
  Object.assign(meta, { complete: true, transferBytes: 300, httpVersion: 'h2' });
  Object.assign(meta.timing, { dnsMs: 3, connectMs: 10, sslMs: 8, sendMs: 1, waitMs: 42, receiveMs: 4, totalMs: 64 });
  const records = await reading;
  assert.equal(records[1].redirectFrom, first.requestId);
  assert.equal(records[1].complete, true);
  assert.equal(records[0].omissions.dnsMs, 'browser timing unavailable');
  const har = serializeHar(records);
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries[0].response.redirectURL, origin + '/new?password=%5Bredacted%5D');
  const entry = har.log.entries[1];
  assert.equal(entry.time, 64);
  assert.equal(entry.timings.blocked, 4);
  assert.equal(entry.timings.ssl, 8);
  assert.equal(entry.request.queryString.length, 2);
  assert.equal(entry.request.postData.params.length, 2);
  assert.equal(entry.request.headers.length, 3);
  assert.equal(entry.response.content.text, '{"ok":true}');
  assert.equal(har.log.entries[0].timings.dns, -1);
  assert.ok(!JSON.stringify(har).includes('hidden'));
  assert.equal((await retainedRequests(state, { requestId: first.requestId })).length, 1);
  assert.equal((await retainedRequests(state, { urlPattern: '/new' })).length, 1);
  readActivity(state, { origin, kind: 'network', clear: true });
  assert.deepEqual(await retainedRequests(state, {}), []);
});
