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
      const { ref, label, ...rest } = receipt;
      assert.deepEqual(rest, { tabId, until, conditionMet: true });
      if (until === 'hidden') return assert.equal(ref, undefined, 'a removed control has no reference');
      assert.ok(ref, `${until} did not return a reference`);
      assert.equal(label, 'Late control');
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
  const { downloadId, fileId } = await assertOutcome(
    mcp,
    { name: 'browser_download', args: { tabId, url, startOnly: true } },
    (receipt) => {
      assert.ok(Number.isInteger(receipt.downloadId));
      assert.ok(receipt.fileId, 'A started download returns an artifact ID.');
      assert.deepEqual(receipt, {
        tabId,
        downloadId: receipt.downloadId,
        started: true,
        fileId: receipt.fileId,
        filename: 'ainsep-fixture-download.txt',
        mimeType: 'text/plain',
        bytes: Buffer.byteLength(downloadContent),
        complete: false,
      });
    },
  );
  const until = 'download_complete';
  const args = { tabId, until, downloadId, timeoutMs: 5000 };
  assertToolError(
    await mcp.callRaw('browser_wait', { ...args, tabId: other.tabId }),
    'Use a downloadId from browser_download or a click receipt in this shared tab.',
  );
  await assertOutcome(mcp, { name: 'browser_wait', args }, async (receipt) => {
    assert.ok(isAbsolute(receipt.path));
    assert.deepEqual(receipt, {
      tabId,
      until,
      conditionMet: true,
      downloadId,
      fileId,
      path: receipt.path,
      filename: basename(receipt.path),
      bytes: Buffer.byteLength(downloadContent),
      mimeType: 'text/plain',
      complete: true,
    });
    assert.equal(await readFile(receipt.path, 'utf8'), downloadContent);
  });
}

function checkPendingDownload({ first, downloadId }, tabId) {
  const { filename, mimeType, bytes, ...progress } = first;
  if (filename !== undefined) assert.ok(filename);
  if (mimeType !== undefined) assert.ok(mimeType);
  if (bytes !== undefined) assert.equal(bytes, Buffer.byteLength(downloadContent));
  assert.deepEqual(progress, {
    tabId,
    until: 'download_complete',
    conditionMet: false,
    timedOut: true,
    scanLimited: false,
    downloadId,
    complete: false,
  });
}

// browser_download buffers the fetch before handing a blob to the browser. Use a real HTTP
// download and restore its ID through the packaged sidebar path to control the final byte.
async function waitForSlowFile({ browser, fixture, panel }, tabId) {
  const url = fixture.url('/slow-download.txt');
  const pending = await panel.evaluate(`(async () => {
    const api = globalThis.browser ?? globalThis.chrome;
    const { createController } = await import(api.runtime.getURL('core/controller/index.js'));
    const { createWebExtensionBrowser } = await import(api.runtime.getURL('webext/browser.js'));
    const { createDownloadPort } = await import(api.runtime.getURL('webext/downloads.js'));
    const files = createDownloadPort(api.downloads);
    const controller = createController({ browser: createWebExtensionBrowser(api), files });
    const tabId = ${tabId};
    const origin = new URL((await api.tabs.get(tabId)).url).origin;
    const downloadId = await files.save(${JSON.stringify(url)}, 'slow-download.txt');
    controller.connect('sidebar', 'Fixture');
    await controller.restoreSidebar('sidebar', { grants: [{ tabId, origin, downloadIds: [downloadId] }] });
    const wait = timeoutMs => controller.call('sidebar', 'browser_wait', {
      args: { tabId, until: 'download_complete', downloadId, timeoutMs },
    });
    const first = await wait(100);
    window.slowFile = wait(5000).finally(() => controller.stop());
    return { first, downloadId };
  })()`);
  const until = 'download_complete';
  checkPendingDownload(pending, tabId);
  fixture.finishDownload();
  const receipt = await panel.evaluate('window.slowFile');
  assert.ok(isAbsolute(receipt.path));
  // Chrome identifies the saved text from its bytes. Firefox keeps the fixture's declared type.
  const savedMimeType = browser === 'chrome' ? 'text/plain' : 'application/octet-stream';
  assert.deepEqual(receipt, {
    tabId,
    until,
    conditionMet: true,
    downloadId: pending.downloadId,
    path: receipt.path,
    filename: basename(receipt.path),
    bytes: Buffer.byteLength(downloadContent),
    mimeType: savedMimeType,
    complete: true,
  });
  assert.equal(await readFile(receipt.path, 'utf8'), downloadContent);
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
    await waitForSlowFile(session, tab.tabId);
  },
};
