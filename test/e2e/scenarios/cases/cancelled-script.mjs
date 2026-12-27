import assert from 'node:assert/strict';
import { assertToolError } from './helpers.mjs';

const neverSettles = 'await new Promise(() => {})';

async function run({ mcp, openFixture, waitFor }) {
  const { tabId } = await openFixture('/form');
  // In Chrome the console log keeps the debugger attached, so cancelling the script does not detach it.
  await mcp.call('browser_console', { tabId });
  assertToolError(
    await mcp.callRaw('browser_evaluate', { tabId, expression: neverSettles }),
    'The browser call timed out. Inspect the page before retrying an action.',
  );
  let next;
  await waitFor(async () => {
    next = await mcp.callRaw('browser_evaluate', { tabId, expression: '20 + 1' });
    return !next.isError;
  }, 'the tab to accept another call after the cancelled script');
  assert.equal(next.structuredContent.value, '21');
  await mcp.call('browser_snapshot', { tabId });
}

export const cancelledScript = {
  id: 'cancelled-script',
  title: 'Free a tab after a cancelled script that awaits a promise which never settles',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  shortCompanionDeadline: true,
  run,
};
