import assert from 'node:assert/strict';
import test from 'node:test';
import { appliedRoute, canReplaceBody, createRouteRules, responseHeaders } from '../../../src/core/network-routes.js';

test('request routes use installation order and give each rule an independent hit counter', () => {
  const url = 'https://fixture.test/products.json';
  let cursor = 0;
  const rules = createRouteRules(() => String(++cursor));
  assert.equal(rules.match({ url }), undefined);
  const block = rules.add({ url: 'https://fixture.test/*', method: 'get', resourceTypes: ['Fetch'], action: 'block' });
  const replace = rules.add({ url, match: 'exact', action: 'replaceBody' });
  const request = { url, type: 'fetch', method: 'GET' };
  assert.equal(rules.match(request).routeId, block.routeId);
  assert.equal(rules.match({ ...request, type: 'image' }).routeId, replace.routeId);
  assert.equal(rules.match({ ...request, method: 'POST' }).routeId, replace.routeId);
  assert.deepEqual(appliedRoute(rules.match(request)), {
    routeId: block.routeId,
    action: 'block',
    upstreamRequest: false,
  });
  assert.equal(rules.list()[0].hits, 1);
  assert.equal(rules.list()[1].hits, 0);
  assert.equal(rules.remove(block.routeId), true);
  assert.equal(rules.remove(block.routeId), false);
  assert.equal(appliedRoute(rules.match(request), 202).status, 202);
  assert.equal(rules.clear(), 1);
  assert.equal(rules.match(request), undefined);
});

test('body replacement removes superseded entity framing and preserves other response headers', () => {
  const entry = (name, value) => ({ name, value });
  assert.deepEqual(
    responseHeaders(
      [
        entry('Content-Type', 'text/html'),
        entry('Content-Length', '100'),
        entry('Content-Encoding', 'gzip'),
        entry('X-Fixture', 'ok'),
      ],
      [entry('content-type', 'application/json'), entry('transfer-encoding', 'chunked')],
    ),
    [entry('X-Fixture', 'ok'), entry('content-type', 'application/json')],
  );
  assert.equal(canReplaceBody('HEAD', 200), false);
  assert.equal(canReplaceBody('GET', 101), false);
  assert.equal(canReplaceBody('GET', 204), false);
  assert.equal(canReplaceBody('GET', 200), true);
});
