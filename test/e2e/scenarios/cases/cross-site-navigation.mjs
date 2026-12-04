import assert from 'node:assert/strict';
import { clickFixture, waitForPage } from './helpers.mjs';

async function run(session) {
  const { fixture, mcp, waitFor } = session;
  const { tabId, page } = await session.openFixture();
  const url = fixture.otherUrl('/');
  const previous = await page.evaluate('location.origin');
  assert.notEqual(new URL(url).origin, previous, 'The fixtures must use different origins.');
  const receipt = await mcp.call('browser_navigate', { tabId, url });
  assert.equal(receipt.dispatched, true, 'The cross-site navigation was not dispatched.');
  await waitForPage({ page, waitFor }, url);
  await clickFixture(session, { tabId, page });
}

export const crossSiteNavigation = {
  id: 'cross-site-navigation',
  title: 'Navigate an agent-opened tab to another site and click a button',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
