import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { reportDownloadContent } from '../fixtures.mjs';
import { assertOutcome, waitForPage } from './helpers.mjs';

export const lateDownload = {
  id: 'late-download',
  title: 'Wait for a slow site download after a click moved to a new page',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, fixture, openFixture, waitFor }) {
    const { tabId, page } = await openFixture('/late-download');
    await page.evaluate(`(() => {
      const button = document.createElement('button');
      button.textContent = 'Refresh report options';
      document.body.prepend(button);
    })()`);
    const earlier = await mcp.call('browser_click', { tabId, selector: 'button' });
    assert.ok(earlier.downloadWatchId);
    const click = await mcp.call('browser_click', { tabId, selector: 'a' });
    assert.ok(click.downloadWatchId, JSON.stringify(click));
    assert.equal(click.download, undefined);
    await waitForPage({ page, waitFor }, fixture.url('/late-download-landing'));
    const name = 'browser_wait';
    const started = await assertOutcome(
      mcp,
      {
        name,
        args: { tabId, until: 'download_started', watchId: click.downloadWatchId, timeoutMs: 12_000 },
      },
      (receipt) => {
        assert.equal(receipt.conditionMet, true);
        assert.equal(receipt.download.uncertain, undefined);
        assert.ok(Number.isInteger(receipt.download.downloadId));
      },
    );
    const downloadId = started.download.downloadId;
    const saved = await mcp.call(name, { tabId, until: 'download_complete', downloadId });
    assert.deepEqual(
      [saved.conditionMet, saved.complete, saved.downloadId, saved.filename, saved.mimeType, saved.bytes],
      [true, true, downloadId, 'late-report.txt', 'text/plain', Buffer.byteLength(reportDownloadContent)],
    );
    assert.ok(isAbsolute(saved.path));
    assert.equal(await readFile(saved.path, 'utf8'), reportDownloadContent);
    const historical = await mcp.call(name, { tabId, until: 'download_started', watchId: click.downloadWatchId });
    assert.equal(historical.download.downloadId, downloadId);
    assert.equal(historical.download.complete, true);
    assert.equal(historical.download.path, saved.path);
    assert.equal(historical.download.mimeType, saved.mimeType);
    assert.equal(historical.download.bytes, saved.bytes);
    const unrelated = await mcp.call(name, {
      tabId,
      until: 'download_started',
      watchId: earlier.downloadWatchId,
      timeoutMs: 150,
    });
    assert.equal(unrelated.conditionMet, false);
  },
};
