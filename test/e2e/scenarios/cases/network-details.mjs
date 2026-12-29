import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

function readHeader(headers, name) {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

const post = {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'mock-authorization', 'X-Fixture': 'trace-request' },
  body: JSON.stringify({ note: 'trace-request', password: 'mock-request-password' }),
};

function loadFrame(page, frame) {
  return page.evaluate(`new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.id = 'network-fixture-frame';
    iframe.src = ${JSON.stringify(frame)};
    iframe.addEventListener('load', () => resolve(), { once: true });
    document.body.append(iframe);
  })`);
}

function fetchInFrame(page, { url, frame }) {
  const request = JSON.stringify({ url, options: post });
  const origin = JSON.stringify(new URL(frame).origin);
  return page.evaluate(`new Promise((resolve) => {
    const iframe = document.querySelector('#network-fixture-frame');
    addEventListener('message', ({ data }) => resolve(data), { once: true });
    iframe.contentWindow.postMessage(${request}, ${origin});
  })`);
}

async function waitForFrameCapture({ mcp, waitFor }, { page, tabId }, { url, frame }) {
  await loadFrame(page, frame);
  let attempt = 0;
  await waitFor(async () => {
    // The Chrome child debugger enables Network after the iframe can already run scripts.
    const probe = url + '?frame-capture-probe=' + ++attempt;
    await fetchInFrame(page, { url: probe, frame });
    const { entries } = await mcp.call('browser_network', { tabId, urlPattern: probe, detail: true });
    return entries.some(({ method, details }) => method === 'POST' && details?.requestBody?.format === 'json');
  }, 'network capture from the cross-origin iframe');
}

async function verifyRequest({ mcp, waitFor }, { page, tabId }, { url, frame }) {
  const input = { tabId, urlPattern: url };
  const raw = await (frame
    ? fetchInFrame(page, { url, frame })
    : page.evaluate(`fetch(${JSON.stringify(url)}, ${JSON.stringify(post)}).then(response => response.json())`));
  assert.equal(raw.result, 'trace-result', 'the response stream must reach the page unchanged');

  await waitFor(
    async () => {
      const { entries } = await mcp.call('browser_network', { ...input, detail: true });
      const detail = entries.find(({ method }) => method === 'POST')?.details;
      return detail?.responseBody?.unavailable !== 'pending' && Boolean(detail?.requestBody);
    },
    `the redacted network details for ${frame ? 'the embedded request' : new URL(url).host}`,
  );
  await assertOutcome(mcp, { name: 'browser_network', args: { ...input, detail: true } }, ({ entries }) => {
    const entry = entries.find(({ method }) => method === 'POST').details;
    assert.equal(readHeader(entry.requestHeaders, 'x-fixture'), 'trace-request');
    assert.equal(readHeader(entry.requestHeaders, 'authorization'), '[redacted]');
    assert.equal(readHeader(entry.responseHeaders, 'x-fixture-response'), 'trace-result');
    assert.equal(
      readHeader(entry.responseHeaders, 'x-fixture-secret'),
      '[redacted]',
      'the sensitive header is redacted, not dropped',
    );
    // Browsers can withhold Set-Cookie from extensions, so check it only where it is reported.
    const cookie = readHeader(entry.responseHeaders, 'set-cookie');
    if (cookie !== undefined) assert.equal(cookie, '[redacted]');
    assert.deepEqual(entry.requestBody.body, { note: 'trace-request', password: '[redacted]' });
    assert.deepEqual(
      entry.responseBody.body,
      { result: 'trace-result', token: '[redacted]' },
      JSON.stringify(entry.responseBody),
    );
  });
  const { entries } = await mcp.call('browser_network', input);
  // A plain read covers the whole tab, so a cross-origin frame's request is listed too.
  assert.ok(
    entries.some(({ method }) => method === 'POST'),
    'the metadata read includes the request',
  );
  assert.ok(entries.every(({ details }) => details === undefined));
}

async function recordHarTraffic(tab, fixture) {
  const endpoint = JSON.stringify(fixture.url('/network-har'));
  await tab.page.evaluate(`(async () => {
    const endpoint = ${endpoint};
    await fetch(endpoint + '?mode=redirect', {
      method: 'POST', body: new URLSearchParams('item=one&item=two&password=mock-form-password')
    }).then(response => response.text());
    await fetch(endpoint + '?mode=missing').then(response => response.text());
    await fetch(endpoint + '?mode=large').then(response => response.text());
    const controller = new AbortController();
    const response = await fetch(endpoint + '?mode=abort', { signal: controller.signal });
    const body = response.text().catch(() => {});
    controller.abort();
    await body;
  })()`);
}

function checkHarEntries({ log }) {
  assert.equal(log.version, '1.2');
  const redirect = log.entries.find(({ response }) => response.status === 307);
  const next = log.entries.find(({ _redirectFrom }) => _redirectFrom === redirect._requestId);
  assert.equal(next.response.status, 200);
  // Chrome can omit the repeated upload on the redirected hop. Inspect the hop where it exposed the form.
  const form = [redirect, next].find(({ request }) => request.postData?.params)?.request.postData;
  assert.ok(form, 'Chrome or Firefox exposed the submitted form');
  assert.deepEqual(
    form.params.filter(({ name }) => name === 'item'),
    [
      { name: 'item', value: 'one' },
      { name: 'item', value: 'two' },
    ],
  );
  assert.ok(log.entries.some(({ response }) => response.status === 404));
  const large = log.entries.find(({ request }) => request.url.includes('mode=large'));
  assert.equal(JSON.parse(large.response.content.text).text.length, 100_000, 'a long body is kept whole');
  assert.ok(
    log.entries.some(({ _omissions, request }) => request.url.includes('mode=abort') && _omissions.responseBody),
  );
}

// A HAR with a long body is larger than one artifact page.
async function readArtifactText(mcp, fileId) {
  let text = '';
  let offset = 0;
  // A HAR from this fixture fills a few pages, so the bound only stops an offset that never ends.
  for (let pages = 0; offset !== undefined && pages < 100; pages += 1) {
    const page = await mcp.call('browser_artifact', { action: 'read', fileId, offset });
    text += page.text;
    offset = page.nextOffset;
  }
  assert.equal(offset, undefined, 'the artifact was read to its end');
  return text;
}

async function verifyHar({ fixture, mcp, waitFor }, tab) {
  const { tabId } = tab;
  const filter = { tabId, urlPattern: '/network-har' };
  await recordHarTraffic(tab, fixture);
  const recent = await waitFor(async () => {
    const { entries } = await mcp.call('browser_network', filter);
    return entries.length >= 5 && entries.find(({ status }) => status === 404);
  }, 'the complete network fixture traffic');
  await assertOutcome(
    mcp,
    { name: 'browser_network', args: { tabId, action: 'get', requestId: recent.requestId } },
    ({ request }) => {
      assert.equal(request.status, 404);
      assert.ok(Array.isArray(request.responseHeaders));
      assert.ok(request.timing.startedAt);
    },
  );
  await assertOutcome(mcp, { name: 'browser_network', args: { ...filter, action: 'har' } }, async ({ file }) => {
    const text = await readArtifactText(mcp, file.fileId);
    const har = JSON.parse(text);
    checkHarEntries(har);
    assert.ok(!text.includes('mock-form-password'));
    assert.ok(!text.includes('mock-redirect-token'));
  });
}

async function verifyNavigationPage({ fixture, mcp, waitFor }, { page, tabId }) {
  await mcp.call('browser_network', { tabId, clear: true });
  const destination = fixture.url('/next');
  await mcp.call('browser_navigate', { tabId, url: fixture.url('/redirect') });
  await waitFor(
    () => page.evaluate(`location.href === ${JSON.stringify(destination)} && document.readyState === 'complete'`),
    'the final HAR document to commit',
  );
  const { file } = await mcp.call('browser_network', { tabId, action: 'har' });
  const { log } = JSON.parse(await readArtifactText(mcp, file.fileId));
  const redirect = log.entries.find(
    ({ request, response }) => request.url === fixture.url('/redirect') && response.status >= 300,
  );
  const final = log.entries.find(({ _redirectFrom }) => _redirectFrom === redirect?._requestId);
  const document = log.pages.find(({ title }) => title === destination);
  assert.ok(document && redirect && final, 'the HAR includes the committed page and both navigation hops');
  assert.equal(redirect.pageref, document.id);
  assert.equal(final.pageref, document.id);
}

async function verifyStartup({ fixture, mcp, waitFor }, { page, tabId }) {
  await page.evaluate(`Promise.all([
    new Promise((resolve) => {
      const iframe = document.createElement('iframe');
      addEventListener('message', ({ data }) => { if (data === 'startup-frame') resolve(); });
      iframe.src = ${JSON.stringify(fixture.otherUrl('/startup-network-frame'))};
      document.body.append(iframe);
    }),
    new Promise((resolve, reject) => {
      const script = ${JSON.stringify(`fetch(${JSON.stringify(fixture.url('/network-har?mode=startup-worker'))}).then(response => response.text()).then(postMessage);`)};
      const url = URL.createObjectURL(new Blob([script], { type: 'application/javascript' }));
      window.startupWorker = new Worker(url);
      startupWorker.onmessage = resolve;
      startupWorker.onerror = reject;
    }),
  ]).then(() => true)`);
  const entries = await waitFor(async () => {
    const result = await mcp.call('browser_network', { tabId, urlPattern: 'mode=startup-' });
    return result.entries.filter(({ status }) => status === 200).length >= 2 && result.entries;
  }, 'the first request sent by both the cross-site frame and the dedicated worker');
  assert.deepEqual(entries.map(({ url }) => new URL(url).search).sort(), [
    '?mode=startup-frame',
    '?mode=startup-worker',
  ]);
}

async function run(context) {
  const { mcp, openFixture, fixture } = context;
  const tab = await openFixture();
  const path = '/network-details';
  const input = { tabId: tab.tabId, urlPattern: path, detail: true };
  assert.equal((await mcp.call('browser_network', input)).total, 0);
  if (context.browser === 'chrome') await verifyStartup(context, tab);
  await verifyRequest(context, tab, { url: fixture.url(path) });
  await verifyRequest(context, tab, { url: fixture.otherUrl(path) });
  const embedded = {
    url: fixture.url(path + '?embedded'),
    frame: fixture.otherUrl('/network-frame'),
  };
  await waitForFrameCapture(context, tab, { ...embedded, url: fixture.url(path) });
  await verifyRequest(context, tab, embedded);
  await verifyHar(context, tab);
  await verifyNavigationPage(context, tab);
}

export const networkDetails = {
  id: 'network-details',
  title: 'Inspect redacted request and response headers and bodies',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
