import assert from 'node:assert/strict';
import { buttonRef } from './helpers.mjs';

// The .invalid domain never resolves, so the failure needs no network.
const unresolved = 'http://nosuch.invalid/';
const reasons = { chrome: 'net::ERR_NAME_NOT_RESOLVED', firefox: 'dnsNotFound' };

function failureText(browser) {
  return `The page could not be loaded (${reasons[browser]}). Check the address, or try again with browser_history reload.`;
}

async function expectFailure({ browser, mcp, waitFor }, tabId) {
  const expected = failureText(browser);
  let reply;
  // The browser accepts the navigation before the lookup fails, so the first reads can still see the old page.
  await waitFor(async () => {
    reply = await mcp.callRaw('browser_snapshot', { tabId });
    return reply.isError === true && reply.content[0].text === expected;
  }, 'the snapshot to explain the failed load').catch((error) => {
    throw new Error(`The last snapshot reply was: ${JSON.stringify(reply)?.slice(0, 500)}`, { cause: error });
  });
  assert.deepEqual(reply.structuredContent, { code: 'NAVIGATION_CHANGED', retryable: false });
  for (const [name, args] of [
    ['browser_page_text', {}],
    ['browser_screenshot', {}],
    ['browser_wait', { until: 'navigation_committed', url: unresolved, timeoutMs: 2000 }],
    ['browser_wait', { until: 'url_matches', url: unresolved, timeoutMs: 2000 }],
  ]) {
    const result = await mcp.callRaw(name, { tabId, ...args });
    assert.equal(result.isError, true, `${name} accepted the browser's error page.`);
    assert.equal(result.content[0].text, expected, `${name} did not explain the failed load.`);
  }
}

async function run(session) {
  const { fixture, mcp, openFixture } = session;
  const { tabId } = await openFixture();
  await mcp.call('browser_navigate', { tabId, url: unresolved });
  await expectFailure(session, tabId);

  const reload = await mcp.call('browser_history', { tabId, direction: 'reload' });
  assert.equal(reload.dispatched, true, 'A failed page could not be reloaded.');
  await expectFailure(session, tabId);

  const url = fixture.url('/');
  await mcp.call('browser_navigate', { tabId, url });
  const wait = await mcp.call('browser_wait', { tabId, until: 'navigation_committed', url });
  assert.equal(wait.conditionMet, true, 'The tab did not leave the failed page.');
  await buttonRef(mcp, tabId);

  const opened = await mcp.call('browser_open', { url: unresolved });
  await expectFailure(session, opened.tabId);
  await mcp.call('browser_tab', { tabId: opened.tabId, action: 'close' });
}

export const failedNavigation = {
  id: 'failed-navigation',
  title: 'Explain a page that could not be loaded, then reload it and leave it',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
