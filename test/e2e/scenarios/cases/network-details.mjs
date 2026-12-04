import assert from 'node:assert/strict';

function readHeader(headers, name) {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

async function run({ mcp, openFixture, waitFor }) {
  const { page, tabId } = await openFixture();
  const input = { tabId, urlPattern: '/network-details' };
  assert.equal((await mcp.call('browser_network', { ...input, detail: true })).total, 0);
  const raw = await page.evaluate(`fetch('/network-details', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'mock-authorization', 'X-Fixture': 'trace-request' },
    body: JSON.stringify({ note: 'trace-request', password: 'mock-request-password' }),
  }).then((response) => response.json())`);
  assert.equal(raw.result, 'trace-result', 'the response stream must reach the page unchanged');

  const entry = await waitFor(async () => {
    const { entries } = await mcp.call('browser_network', { ...input, detail: true });
    const detail = entries[0]?.details;
    return detail?.responseBody?.unavailable !== 'pending' && detail;
  }, 'the redacted network details');
  assert.equal(readHeader(entry.requestHeaders, 'x-fixture'), 'trace-request');
  assert.equal(readHeader(entry.requestHeaders, 'authorization'), '[redacted]');
  assert.equal(readHeader(entry.responseHeaders, 'x-fixture-response'), 'trace-result');
  const cookie = readHeader(entry.responseHeaders, 'set-cookie');
  if (cookie !== undefined) assert.equal(cookie, '[redacted]');
  assert.deepEqual(entry.requestBody.body, { note: 'trace-request', password: '[redacted]' });
  assert.deepEqual(
    entry.responseBody.body,
    { result: 'trace-result', token: '[redacted]' },
    JSON.stringify(entry.responseBody),
  );
  assert.equal((await mcp.call('browser_network', input)).entries[0].details, undefined);
}

export const networkDetails = {
  id: 'network-details',
  title: 'Inspect redacted request and response headers and bodies',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
