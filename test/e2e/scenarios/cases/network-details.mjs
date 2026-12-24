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

function fetchInFrame(page, { url, frame }) {
  const request = JSON.stringify({ url, options: post });
  const origin = JSON.stringify(new URL(frame).origin);
  return page.evaluate(`new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.src = ${JSON.stringify(frame)};
    iframe.addEventListener('load', () => iframe.contentWindow.postMessage(${request}, ${origin}), { once: true });
    addEventListener('message', ({ data }) => resolve(data), { once: true });
    document.body.append(iframe);
  })`);
}

async function verifyRequest({ mcp, waitFor }, { page, tabId }, { url, frame }) {
  const input = { tabId, urlPattern: url };
  const raw = await (frame
    ? fetchInFrame(page, { url, frame })
    : page.evaluate(`fetch(${JSON.stringify(url)}, ${JSON.stringify(post)}).then(response => response.json())`));
  assert.equal(raw.result, 'trace-result', 'the response stream must reach the page unchanged');

  await waitFor(async () => {
    const { entries } = await mcp.call('browser_network', { ...input, detail: true });
    const detail = entries.find(({ method }) => method === 'POST')?.details;
    return detail?.responseBody?.unavailable !== 'pending' && Boolean(detail?.requestBody);
  }, 'the redacted network details');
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
  // A plain read lists only the shared origin's requests. Chrome attributes a CORS preflight to the
  // request URL, so the preflight can appear while the cross-origin frame's own request must not.
  if (frame)
    assert.ok(
      !entries.some(({ method }) => method === 'POST'),
      'the metadata read omits the cross-origin frame request',
    );
  else assert.ok(entries.length >= 1, 'the metadata read includes requests initiated by the main page');
  assert.ok(entries.every(({ details }) => details === undefined));
}

async function run(context) {
  const { mcp, openFixture, fixture } = context;
  const tab = await openFixture();
  const path = '/network-details';
  const input = { tabId: tab.tabId, urlPattern: path, detail: true };
  assert.equal((await mcp.call('browser_network', input)).total, 0);
  await verifyRequest(context, tab, { url: fixture.url(path) });
  await verifyRequest(context, tab, { url: fixture.otherUrl(path) });
  await verifyRequest(context, tab, {
    url: fixture.url(path + '?embedded'),
    frame: fixture.otherUrl('/network-frame'),
  });
}

export const networkDetails = {
  id: 'network-details',
  title: 'Inspect redacted request and response headers and bodies',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
