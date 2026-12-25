import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

async function fire(page, value) {
  return page.evaluate(`window.fixtureLogpoint(${JSON.stringify(value)})`);
}

async function expectLog({ mcp, waitFor }, { tabId, logpointId, after }, text) {
  return waitFor(async () => {
    const { entries } = await mcp.call('browser_console', { tabId, action: 'read', after });
    return entries.find((entry) => entry.logpointId === logpointId && entry.text.includes(text));
  }, 'the logpoint produced a console entry');
}

async function run(context) {
  const { mcp, openFixture, fixture, waitFor } = context;
  const { page, tabId } = await openFixture('/logpoints');
  assert.equal(await page.evaluate('window.fixtureEvalBlocked()'), true);
  const { nextSequence: after } = await mcp.call('browser_console', { tabId, action: 'read' });
  const logpoint = {
    url: fixture.url('/logpoint-fixture.js'),
    // Line three runs after the outgoing debugger statement has been resumed.
    line: 3,
    message: 'fixture logpoint',
    expressions: ['value * 2', 'source', 'values', 'missingVariable'],
  };
  const { logpointId } = await assertOutcome(
    mcp,
    { name: 'browser_console', args: { tabId, action: 'setLogpoint', logpoint } },
    (result) => {
      assert.equal(result.state, 'resolved');
      assert.ok(result.locations.length);
    },
  );
  assert.equal(await fire(page, 7), 8);
  const entry = await expectLog(context, { tabId, logpointId, after }, 'fixture logpoint 14 page-source page-values');
  assert.equal(entry.source, 'logpoint');
  assert.ok(entry.text.includes('[expression unavailable]'));
  await mcp.call('browser_history', { tabId, direction: 'reload' });
  await waitFor(() => page.evaluate('typeof window.fixtureLogpoint === "function"'), 'the logpoint fixture reloaded');
  assert.equal(await fire(page, 9), 10);
  const last = await expectLog(context, { tabId, logpointId, after: entry.sequence }, 'fixture logpoint 18');
  assert.equal((await mcp.call('browser_console', { tabId, action: 'removeLogpoint', logpointId })).removed, true);
  assert.equal(await fire(page, 11), 12);
  const { entries } = await mcp.call('browser_console', { tabId, action: 'read', after: last.sequence });
  assert.ok(!entries.some((entry) => entry.logpointId === logpointId));
}

export const logpoints = {
  id: 'logpoints',
  title: 'Observe script values without pausing Chrome',
  browsers: ['chrome'],
  dpr: [1],
  run,
};
