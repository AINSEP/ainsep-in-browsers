import assert from 'node:assert/strict';
import { toolContent } from '../mcp.mjs';

export const longMcpWait = {
  id: 'long-mcp-wait',
  title: 'A full browser wait outlasts the client’s inactivity timeout',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, openFixture }) {
    const { tabId } = await openFixture();
    const progressToken = 'full-wait';
    // Exercise the entire advertised wait, including the last 30 seconds past the MCP client timeout.
    const timeoutMs = 90_000;
    const started = performance.now();
    const args = { tabId, selector: '#never-present', timeoutMs, until: 'visible' };
    const response = await mcp.callRaw('browser_wait', args, { progressToken });
    assert.equal(toolContent('browser_wait', response).conditionMet, false);
    assert.ok(performance.now() - started >= timeoutMs, 'The browser ran the entire requested wait.');
    assert.ok(mcp.progress.length >= 2, 'The client received repeated progress notifications.');
    for (const [index, report] of mcp.progress.entries()) {
      assert.equal(report.progressToken, progressToken);
      assert.ok(report.progress > (mcp.progress[index - 1]?.progress ?? 0));
    }
  },
};
