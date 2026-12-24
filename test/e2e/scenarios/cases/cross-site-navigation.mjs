import assert from 'node:assert/strict';
import { assertOutcome, clickFixture, fixtureRef, waitForPage } from './helpers.mjs';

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

  await followFormRedirect(session);
}

async function followFormRedirect({ fixture, mcp, waitFor, openFixture }) {
  const { tabId, page } = await openFixture('/form-redirect');
  const ref = await fixtureRef(mcp, tabId, 'Send fixture form');
  await assertOutcome(mcp, { name: 'browser_click', args: { tabId, ref } }, (receipt) => {
    assert.equal(receipt.dispatched, true, 'The form submission was not dispatched.');
    assert.equal(receipt.navigated, true, 'The redirect commit was not reported.');
    assert.equal(receipt.url, fixture.url('/next'), 'The receipt reported the final destination.');
  });
  await waitForPage({ page, waitFor }, fixture.url('/next'));
}

export const crossSiteNavigation = {
  id: 'cross-site-navigation',
  title: 'Navigate an agent-opened tab to another site, click a button and follow a form redirect',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
