import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

async function verifyVitals(mcp, tabId) {
  return assertOutcome(mcp, { name: 'browser_page_metrics', args: { tabId, vitals: true } }, ({ vitals }) => {
    assert.equal(vitals.source, 'performance-observer');
    for (const key of ['lcpMs', 'cls', 'inpMs']) {
      if (vitals[key] === null) assert.ok(vitals.reasons[key]);
      else assert.ok(vitals[key] >= 0);
    }
  });
}

function runFixtureWork({ page, waitFor }, description) {
  // Each document records this mark once. A pending reload may still expose the previous document to the driver.
  return waitFor(
    () =>
      page.evaluate(`(() => {
        if (typeof window.performWork !== 'function' || performance.getEntriesByName('fixture-work', 'mark').length) {
          return false;
        }
        window.performWork();
        return true;
      })()`),
    description,
  );
}

async function run({ browser, mcp, openFixture, waitFor }) {
  const { tabId, page } = await openFixture('/performance-trace');
  const format = browser === 'chrome' ? 'chrome-trace' : 'web-performance';
  const started = await mcp.call('browser_diagnostics', { tabId, action: 'startTrace' });
  const { traceId } = started;
  assert.equal(started.format, format);
  await runFixtureWork({ page, waitFor }, 'the performance fixture to run');
  await verifyVitals(mcp, tabId);
  await mcp.call('browser_history', { tabId, direction: 'reload' });
  await runFixtureWork({ page, waitFor }, 'the reloaded performance fixture to run');
  const status = await mcp.call('browser_diagnostics', { tabId, action: 'traceStatus', traceId });
  assert.equal(status.active, true);
  const reply = await assertOutcome(
    mcp,
    { name: 'browser_diagnostics', args: { tabId, action: 'stopTrace', traceId, output: 'file' } },
    ({ summary, file }) => {
      assert.ok(summary.documents >= 1);
      assert.ok(summary.totalBlockingTimeMs >= 0);
      assert.ok(summary.observations.length);
      assert.equal(file.complete, true);
      assert.ok(Number.isInteger(file.downloadId));
    },
  );
  const { text } = await mcp.call('browser_artifact', { action: 'read', fileId: reply.file.fileId });
  assert.match(text, /"format"/);
  assert.ok(text.includes(format));
  const unfinished = await mcp.call('browser_diagnostics', { tabId, action: 'startTrace' });
  const discarded = await mcp.call('browser_diagnostics', {
    tabId,
    action: 'discardTrace',
    traceId: unfinished.traceId,
  });
  assert.equal(discarded.discarded, true);
}

export const performanceTrace = {
  id: 'performance-trace',
  title: 'Read Web Vitals and save a trace across navigation',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
