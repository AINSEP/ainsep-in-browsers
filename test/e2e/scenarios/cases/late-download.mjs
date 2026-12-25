import assert from 'node:assert/strict';
import { reportDownloadContent } from '../fixtures.mjs';
import { assertOutcome, waitForPage } from './helpers.mjs';

export const lateDownload = {
  id: 'late-download',
  title: 'Wait for a slow site download after a click moved to a new page',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, fixture, openFixture, waitFor }) {
    const { tabId, page } = await openFixture('/late-download');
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
        assert.ok(Number.isInteger(receipt.download.downloadId));
      },
    );
    const downloadId = started.download.downloadId;
    const saved = await mcp.call(name, { tabId, until: 'download_complete', downloadId });
    assert.deepEqual(
      [saved.conditionMet, saved.filename, saved.bytes],
      [true, 'late-report.txt', Buffer.byteLength(reportDownloadContent)],
    );
    const historical = await mcp.call(name, { tabId, until: 'download_started', watchId: click.downloadWatchId });
    assert.equal(historical.download.downloadId, downloadId);
  },
};
