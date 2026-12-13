import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { downloadContent } from '../fixtures.mjs';
import { assertOutcome, assertToolError, waitForPage } from './helpers.mjs';

async function waitForElement({ mcp }, { tabId, page }) {
  const selector = '#late-control';
  // The hidden fixture remains unchanged for the entire first wait.
  assert.deepEqual(await mcp.call('browser_wait', { tabId, selector, until: 'visible', timeoutMs: 100 }), {
    tabId,
    until: 'visible',
    conditionMet: false,
    timedOut: true,
    scanLimited: false,
  });
  for (const [until, change] of [
    ['visible', 'control.hidden = false'],
    ['enabled', 'control.disabled = false'],
    ['hidden', 'control.remove()'],
  ]) {
    const args = { tabId, selector, until, timeoutMs: 3000 };
    // Each fixture transition happens after the wait starts polling.
    await page.evaluate(
      `void setTimeout(() => { const control = document.querySelector('${selector}'); ${change}; }, 350)`,
    );
    await assertOutcome(mcp, { name: 'browser_wait', args }, (receipt) => {
      assert.deepEqual(receipt, { tabId, until, conditionMet: true });
    });
  }
}

async function waitForNetworkAndNavigation({ mcp, fixture, waitFor }, { tabId, page }) {
  await page.evaluate(
    "void (window.requestDone = false, fetch('/delayed').then(() => { window.requestDone = true; }))",
  );
  const noise = { tabId, until: 'network_idle', timeoutMs: 100 };
  assert.deepEqual(await mcp.call('browser_wait', noise), {
    tabId,
    until: 'network_idle',
    conditionMet: false,
    timedOut: true,
    scanLimited: false,
  });
  assert.equal(await page.evaluate('window.requestDone'), false);
  assert.deepEqual(await mcp.call('browser_wait', { ...noise, timeoutMs: 5000 }), {
    tabId,
    until: 'network_idle',
    conditionMet: true,
  });
  assert.equal(await page.evaluate('window.requestDone'), true);
  const until = 'navigation_committed';
  const url = fixture.url('/next');
  const committed = mcp.call('browser_wait', { tabId, until, url, timeoutMs: 5000 });
  await page.click('a[href="/next"]');
  assert.deepEqual(await committed, { tabId, until, conditionMet: true, url });
  await waitForPage({ page, waitFor }, url);
  const next = fixture.otherUrl('/next');
  // Allow the initial document probe to complete before changing sites.
  await page.evaluate('void setTimeout(() => location.assign(' + JSON.stringify(next) + '), 500)');
  const observed = await mcp.call('browser_wait', { tabId, until, timeoutMs: 5000 });
  assert.deepEqual(observed, { tabId, until, conditionMet: true, url: next });
  await waitForPage({ page, waitFor }, next);
}

async function waitForFile({ mcp, fixture, openFixture }, tabId) {
  const other = await openFixture('/form');
  const url = fixture.url('/fixture-download.txt');
  const { downloadId } = await assertOutcome(
    mcp,
    { name: 'browser_download', args: { tabId, url, startOnly: true } },
    (receipt) => {
      assert.ok(Number.isInteger(receipt.downloadId));
      assert.deepEqual(receipt, { tabId, downloadId: receipt.downloadId, started: true });
    },
  );
  const until = 'download_complete';
  const args = { tabId, until, downloadId, timeoutMs: 5000 };
  assertToolError(
    await mcp.callRaw('browser_wait', { ...args, tabId: other.tabId }),
    'Use a downloadId from browser_download in this shared tab.',
  );
  await assertOutcome(mcp, { name: 'browser_wait', args }, async (receipt) => {
    assert.ok(isAbsolute(receipt.path));
    assert.deepEqual(receipt, {
      tabId,
      until,
      conditionMet: true,
      downloadId,
      path: receipt.path,
      filename: basename(receipt.path),
      bytes: Buffer.byteLength(downloadContent),
    });
    assert.equal(await readFile(receipt.path, 'utf8'), downloadContent);
  });
}

export const extendedWaits = {
  id: 'extended-waits',
  title: 'Wait for element states, a committed document, a tracked file and network idle',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const tab = await session.openFixture('/wait-conditions');
    await waitForElement(session, tab);
    await waitForNetworkAndNavigation(session, tab);
    await waitForFile(session, tab.tabId);
  },
};
