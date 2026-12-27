import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function fetchFixture(tab, url) {
  return tab.page.evaluate(`fetch(${JSON.stringify(url)}).then(
    async (response) => ({ status: response.status, body: await response.text() }),
    () => ({ blocked: true })
  )`);
}

function addRoute(mcp, tabId, route) {
  return assertOutcome(mcp, { name: 'browser_network', args: { tabId, action: 'route', route } }, (reply) => {
    assert.equal(reply.installed, true);
    assert.equal(reply.hits, 0);
  });
}

async function abortRequests(tab, url) {
  const cancelled = await tab.page.evaluate(`Promise.all(Array.from({ length: 32 }, (_, index) => {
    const controller = new AbortController();
    const result = fetch(${JSON.stringify(url)}, { signal: controller.signal }).then(
      () => false,
      (error) => error.name === 'AbortError',
    );
    if (index % 2 === 0) queueMicrotask(() => controller.abort());
    else setTimeout(() => controller.abort(), 0);
    return result;
  })).then((results) => results.filter(Boolean).length)`);
  assert.ok(cancelled > 0, 'the page must cancel real fetch calls during interception');
}

// A dedicated worker must boot and stay running without breaking the page's interception or emulation.
async function startDedicatedWorker(tab) {
  const reply = await tab.page.evaluate(`new Promise((resolve, reject) => {
    const source = "self.onmessage = (event) => self.postMessage(event.data);";
    const blobUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const worker = new Worker(blobUrl);
    globalThis.__networkRouteWorker = worker;
    worker.onmessage = (event) => {
      URL.revokeObjectURL(blobUrl);
      resolve(event.data);
    };
    worker.onerror = (event) => {
      URL.revokeObjectURL(blobUrl);
      reject(new Error(event.message || 'Dedicated worker failed'));
    };
    worker.postMessage('ready');
  })`);
  assert.equal(reply, 'ready');
}

async function inspectMock({ mcp, fixture, browser }, tab) {
  if (browser !== 'chrome') return;
  const url = fixture.url('/network-route?mock=1');
  const response = { status: 201, statusText: 'Created', body: 'from-fixture' };
  const { routeId } = await addRoute(mcp, tab.tabId, { url, match: 'exact', action: 'fulfill', response });
  assert.deepEqual(await fetchFixture(tab, url), { status: 201, body: 'from-fixture' });
  await mcp.call('browser_emulate', { tabId: tab.tabId, action: 'set', timezone: 'Europe/Paris' });
  await abortRequests(tab, url);
  await startDedicatedWorker(tab);
  assert.equal((await mcp.call('browser_emulate', { tabId: tab.tabId, action: 'status' })).timezone, 'Europe/Paris');
  assert.deepEqual(await fetchFixture(tab, url), { status: 201, body: 'from-fixture' });
  assert.equal((await fetchFixture(tab, fixture.url('/network-route-counter'))).body, '0');
  return routeId;
}

async function run(context) {
  const { mcp, openFixture, fixture } = context;
  const tab = await openFixture();
  const { tabId } = tab;
  const url = fixture.url('/network-route');
  const mockId = await inspectMock(context, tab);
  const block = await addRoute(mcp, tabId, { url, match: 'exact', action: 'block' });
  assert.deepEqual(await fetchFixture(tab, url), { blocked: true });
  assert.equal((await fetchFixture(tab, fixture.url('/network-route-counter'))).body, '0');
  const unroute = await mcp.call('browser_network', { tabId, action: 'unroute', routeId: block.routeId });
  assert.equal(unroute.removed, true);
  const { routeId } = await addRoute(mcp, tabId, {
    url,
    match: 'exact',
    action: 'replaceBody',
    response: { body: 'replaced' },
  });
  assert.deepEqual(await fetchFixture(tab, url), { status: 202, body: 'replaced' });
  assert.equal((await fetchFixture(tab, fixture.url('/network-route-counter'))).body, '1');
  const { routes } = await mcp.call('browser_network', { tabId, action: 'routes' });
  assert.equal(routes.find((rule) => rule.routeId === routeId).hits, 1);
  if (mockId) assert.ok(routes.find((rule) => rule.routeId === mockId).hits >= 2);
  await mcp.call('browser_release_tab', { tabId });
  assert.deepEqual(await fetchFixture(tab, url), { status: 202, body: 'upstream' });
}

export const networkRoutes = {
  id: 'network-routes',
  title: 'Route a blocked request and replace or fulfill a fixture response',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
