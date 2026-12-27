import assert from 'node:assert/strict';
import test from 'node:test';
import { createActivity, readActivity } from '../../../src/core/activity-log.js';
import { serializeHar } from '../../../src/core/har.js';
import {
  recordHeaders,
  networkPageTracking,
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

test('HAR assigns page references and reports available declared sizes without reading raw content', () => {
  const page = {
    id: 'page-1',
    title: 'https://fixture.test/',
    startedDateTime: '2026-12-25T12:00:00.000Z',
    pageTimings: {},
  };
  const header = (name, value) => ({ name, value });
  const base = {
    page,
    requestId: 'request-1',
    method: 'GET',
    type: 'Fetch',
    url: 'https://fixture.test/data',
    timing: {
      startedAt: page.startedDateTime,
      dnsMs: null,
      connectMs: null,
      sendMs: null,
      waitMs: null,
      receiveMs: null,
      totalMs: null,
    },
    requestBody: { unavailable: 'not captured' },
    responseBody: { format: 'form', body: [['note', 'ok']] },
    requestHeaders: [header('Content-Length', '0')],
    responseHeaders: [header('Content-Length', '20')],
  };
  const gzip = { ...base, responseHeaders: [header('Content-Length', '17'), header('Content-Encoding', 'gzip')] };
  const fallback = {
    ...base,
    url: 'opaque request URL',
    requestBody: { format: 'json', body: { enabled: true } },
    requestHeaders: [header('Content-Length', 'invalid')],
    responseHeaders: [header('Content-Length', ' ')],
  };
  const prose = {
    ...base,
    requestBody: { format: 'text', body: 'sent words' },
    responseBody: { format: 'text', body: '<p>page</p>' },
    requestHeaders: [header('Content-Type', 'text/plain')],
  };
  const [text] = serializeHar([prose]).log.entries;
  assert.deepEqual(text.request.postData, { mimeType: 'text/plain', text: 'sent words' });
  assert.equal(text.response.content.text, '<p>page</p>');
  const { log } = serializeHar([base, gzip, fallback]);
  assert.deepEqual(log.pages, [page]);
  assert.equal(log.entries[0].pageref, page.id);
  assert.equal(log.entries[0].request.bodySize, 0);
  assert.equal(log.entries[0].response.content.size, 20);
  assert.equal(log.entries[0].response.content.text, 'note=ok');
  assert.equal(log.entries[1].response.content.size, -1);
  assert.equal(log.entries[1].response.bodySize, 17);
  const { request, response } = log.entries[2];
  assert.deepEqual(request.queryString, []);
  assert.deepEqual(request.postData, { mimeType: 'application/json', text: '{"enabled":true}' });
  assert.equal(request.bodySize, -1);
  assert.equal(response.bodySize, -1);
});

test('a committed document moves its navigation request and redirect chain to its new HAR page', async () => {
  let number = 0;
  const newId = () => String(++number);
  const activity = createActivity(1000);
  const origin = 'https://fixture.test';
  const state = {
    ...activity,
    newId,
    ...networkPageTracking(newId, {
      url: origin + '/first',
      startedAt: 1000,
      now: () => 1500,
      buffer: activity.network,
    }),
  };
  const add = (path, navigation, previous) =>
    trackRequest(
      state,
      { origin, url: origin + path, method: 'GET' },
      {
        startedAt: 1200,
        navigation,
        previous: previous && { entry: previous },
      },
    );
  const prior = add('/first.js', false);
  const redirect = add('/redirect', true);
  const final = add('/next', true, redirect);
  const pending = await retainedRequests(state, { requestId: final.requestId });
  assert.equal(pending[0].page, undefined);
  state.navigation({});
  requestMetadata(prior).complete = true;
  assert.equal(
    (await retainedRequests(state, { requestId: prior.requestId }))[0].responseBody.unavailable,
    'not captured',
  );
  state.navigation({ url: origin + '/next' });
  const { log } = serializeHar(await retainedRequests(state, {}));
  const refs = new Map(log.entries.map(({ _requestId, pageref }) => [_requestId, pageref]));
  assert.notEqual(refs.get(prior.requestId), refs.get(redirect.requestId));
  assert.equal(refs.get(redirect.requestId), refs.get(final.requestId));
  assert.equal(log.pages.find(({ id }) => id === refs.get(final.requestId)).title, origin + '/next');
});
