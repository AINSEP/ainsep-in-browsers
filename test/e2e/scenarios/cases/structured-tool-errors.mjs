import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { assertToolError, buttonRef, waitForPage } from './helpers.mjs';

const query = 'This fixture text will never appear.';

function assertFailure(result, message, { code, retryable = false }) {
  assertToolError(result, message);
  assert.deepEqual(result.structuredContent, { code, retryable });
}

async function waitForActiveCall({ mcp, waitFor }, tabId) {
  await waitFor(async () => {
    const result = await mcp.callRaw('browser_snapshot', { tabId });
    return result.isError === true && result.content[0].text === 'This tab already has a tool call in progress.';
  }, 'the page wait to own the tab claim');
  // The claim precedes the first probe. Give the wait a poll interval to bind to the original document.
  await delay(150);
}

async function interruptWait(session, { tabId, page }) {
  const { mcp, fixture, waitFor, panel } = session;
  const args = { tabId, query, timeoutMs: 12_000 };
  const navigating = mcp.callRaw('browser_wait', args);
  await waitForActiveCall(session, tabId);
  await page.click('a[href="/next"]');
  assertFailure(await navigating, 'The page or session changed.', { code: 'NAVIGATION_CHANGED' });
  await waitForPage({ page, waitFor }, fixture.url('/next'));

  const closing = mcp.callRaw('browser_wait', args);
  await waitForActiveCall(session, tabId);
  await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).tabs.remove(${tabId})`);
  assertFailure(await closing, 'This tab is not shared with your session.', { code: 'TAB_CLOSED' });
}

async function run(session) {
  const { mcp, openFixture } = session;
  const first = await openFixture();
  const { tabId } = first;
  const ref = await buttonRef(mcp, tabId);
  await mcp.call('browser_snapshot', { tabId });
  const staleText = 'Stale or unknown element reference. Take a fresh snapshot.';
  const staleDetails = { code: 'STALE_REF', retryable: true };
  assertFailure(await mcp.callRaw('browser_click', { tabId, ref }), staleText, staleDetails);
  const steps = [{ name: 'browser_click', arguments: { tabId, ref } }];
  assert.deepEqual(await mcp.call('browser_batch', { steps }), {
    complete: false,
    entries: [],
    failedTool: 'browser_click',
    error: staleText,
    errorDetails: staleDetails,
  });
  assert.deepEqual(await mcp.call('browser_batch', { steps, continueOnError: true }), {
    complete: false,
    entries: [{ name: 'browser_click', error: staleText, errorDetails: staleDetails }],
  });
  const typed = await mcp.call('browser_form_fill', { tabId, fields: [{ ref, value: 'Sample' }] });
  assert.deepEqual(typed, {
    tabId,
    complete: false,
    entries: [{ field: 1, dispatched: false, error: 'Stale or unknown form reference.', errorDetails: staleDetails }],
  });
  const preflight = await mcp.callRaw('browser_fill_form', { tabId, fields: [{ ref, kind: 'text', text: 'Sample' }] });
  assertFailure(preflight, 'Stale or unknown form reference. Take a fresh snapshot.', staleDetails);
  await interruptWait(session, first);
  assertFailure(await mcp.callRaw('browser_snapshot', { tabId }), 'This tab is not shared with your session.', {
    code: 'NO_ACCESS',
  });
  const second = await openFixture();
  assertFailure(
    await mcp.callRaw('browser_wait', { tabId: second.tabId, query, timeoutMs: 12_000 }),
    'The browser call timed out. Inspect the page before retrying an action.',
    { code: 'TIMEOUT' },
  );
}

export const structuredToolErrors = {
  id: 'structured-tool-errors',
  title: 'Preserve MCP error messages and expose recovery metadata for common failures',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  shortCompanionDeadline: true,
  run,
};
