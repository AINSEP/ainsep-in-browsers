import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assertToolError, buttonRef, waitForPage, notSharedMessage } from './helpers.mjs';

const query = 'This fixture text will never appear.';
const marker = 'data-ainsep-test-wait-probed';
// The page must still be waiting when the scenario navigates, closes the tab, or forces a companion timeout.
const timeoutMs = 12_000;

function assertFailure(result, message, { code, retryable = false }) {
  assertToolError(result, message);
  assert.deepEqual(result.structuredContent, { code, retryable });
}

async function prepareExtension(extension) {
  const file = join(extension, 'core', 'page', 'page.js');
  const source = await readFile(file, 'utf8');
  const probe = "if (operation.kind === 'wait-probe') return { matched:";
  assert.ok(source.includes(probe), 'The packaged text wait probe was not found.');
  // Mark the fixture document when the real text probe runs in the disposable extension copy.
  const mark = `if (operation.kind === 'wait-probe' && query === ${JSON.stringify(query)}) {
      document.documentElement.setAttribute(${JSON.stringify(marker)}, '');
    }`;
  await writeFile(file, source.replace(probe, `${mark}\n    ${probe}`));
}

async function interruptWait(session, { tabId, page }) {
  const { mcp, fixture, waitFor, panel } = session;
  const args = { tabId, query, timeoutMs };
  const waitForProbe = () =>
    waitFor(
      () => page.evaluate(`document.documentElement.hasAttribute('${marker}')`),
      'the wait to probe its document',
    );
  const navigating = mcp.callRaw('browser_wait', args);
  await waitForProbe();
  await page.click('a[href="/next"]');
  assertFailure(await navigating, 'The page or session changed.', { code: 'NAVIGATION_CHANGED' });
  await waitForPage({ page, waitFor }, fixture.url('/next'));

  const closing = mcp.callRaw('browser_wait', args);
  await waitForProbe();
  await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).tabs.remove(${tabId})`);
  assertFailure(await closing, notSharedMessage, { code: 'TAB_CLOSED' });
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
  assertFailure(await mcp.callRaw('browser_snapshot', { tabId }), notSharedMessage, {
    code: 'NO_ACCESS',
  });
}

async function assertCompanionTimeout({ mcp, openFixture }) {
  const { tabId } = await openFixture();
  assertFailure(
    await mcp.callRaw('browser_wait', { tabId, query, timeoutMs }),
    'The browser call timed out. Inspect the page before retrying an action.',
    { code: 'TIMEOUT' },
  );
}

export const structuredToolErrors = {
  id: 'structured-tool-errors',
  title: 'Preserve MCP error messages and expose recovery metadata for common failures',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  prepareExtension,
  run,
};

export const structuredToolTimeout = {
  id: 'structured-tool-timeout',
  title: 'Preserve the MCP error message and recovery metadata when the companion times out',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  // Only this case needs the companion timer to expire before the page wait.
  shortCompanionDeadline: true,
  run: assertCompanionTimeout,
};
