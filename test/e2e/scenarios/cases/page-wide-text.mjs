import assert from 'node:assert/strict';
import { assertOutcome, waitForPage } from './helpers.mjs';

async function run(session) {
  const { mcp, fixture, waitFor } = session;
  const { tabId, page } = await session.openFixture();
  const url = fixture.url('/split-text');
  await mcp.call('browser_navigate', { tabId, url });
  await waitForPage({ page, waitFor }, url);
  const check = (condition, query, met) =>
    assertOutcome(mcp, { name: 'browser_verify', args: { tabId, condition, query } }, (receipt) =>
      assert.deepEqual(receipt, { tabId, condition, conditionMet: met }, `${condition}: ${query}`),
    );
  for (const query of ['Hello Ann, order #1 is confirmed', 'Written inside the page']) {
    await check('text_present', query, true);
    await check('text_absent', query, false);
  }
  // An unreadable blank or hidden frame would list unreadFrames here and leave the absence unproved.
  for (const query of ['First block second block', 'Text nobody sees', 'Payment accepted'])
    await check('text_absent', query, true);
  const { matches } = await mcp.call('browser_find', { tabId, pattern: 'order #\\d is' });
  assert.equal(matches[0].text, 'Hello Ann, order #1 is confirmed');

  const query = 'Payment accepted';
  const frame = "document.querySelector('#outside')";
  const present = mcp.call('browser_wait', { tabId, query, timeoutMs: 8000 });
  await page.evaluate(`void (${frame}.src = ${JSON.stringify(fixture.otherUrl('/split-frame'))})`);
  assert.deepEqual(await present, { tabId, until: 'present', conditionMet: true });
  const absent = mcp.call('browser_wait', { tabId, query, until: 'absent', timeoutMs: 8000 });
  await page.evaluate(`void ${frame}.remove()`);
  assert.deepEqual(await absent, { tabId, until: 'absent', conditionMet: true });
}

export const pageWideText = {
  id: 'page-wide-text',
  title: 'Find text split by inline elements and text inside frames',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
