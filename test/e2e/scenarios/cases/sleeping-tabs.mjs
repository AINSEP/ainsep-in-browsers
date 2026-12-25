import assert from 'node:assert/strict';
import { buttonRef } from './helpers.mjs';

const api = '(globalThis.browser ?? globalThis.chrome)';
const reloaded = /unloaded this page .* loaded it again/;

async function sleep({ panel, waitFor }, tabId) {
  await panel.evaluate(`${api}.tabs.discard(${tabId}).then(() => true)`);
  await waitFor(
    () => panel.evaluate(`${api}.tabs.get(${tabId}).then(({ discarded }) => discarded)`),
    'the browser to unload the tab',
  );
}

export const sleepingTabs = {
  id: 'sleeping-tabs',
  title: 'Wake a tab that the browser unloaded and carry on',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const { mcp, openFixture, note } = session;
    const { tabId } = await openFixture();
    const ref = await buttonRef(mcp, tabId);

    await sleep(session, tabId);
    const stale = await mcp.callRaw('browser_click', { tabId, ref });
    assert.equal(stale.isError, true, 'A reference from before the reload was accepted.');
    assert.match(stale.content[0].text, reloaded);
    assert.deepEqual(stale.structuredContent, { code: 'STALE_REF', retryable: true });
    const click = await mcp.call('browser_click', { tabId, ref: await buttonRef(mcp, tabId) });
    assert.ok(click.dispatched, 'The reloaded page could not be used.');

    await sleep(session, tabId);
    const snapshot = await mcp.call('browser_snapshot', { tabId });
    assert.match(snapshot.pageReloaded, reloaded);
    assert.ok(snapshot.frames[0].elements.length, 'The snapshot was taken before the page loaded.');

    await sleep(session, tabId);
    const taken = await mcp.call('browser_request_tab', { tabId });
    assert.match(taken.pageReloaded, reloaded);
    assert.equal('pageReloaded' in (await mcp.call('browser_snapshot', { tabId })), false);
    note('An unloaded tab loads again for a click, a snapshot and a tab request, and the reply says so.');
  },
};
