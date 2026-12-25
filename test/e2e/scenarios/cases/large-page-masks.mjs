import assert from 'node:assert/strict';

async function run(session) {
  const { tabId } = await session.openFixture('/large-private');
  await session.mcp.call('browser_tab', { tabId, action: 'focus' });
  const region = { x: 0, y: 0, width: 400, height: 120 };
  const { regionsMasked } = await session.mcp.call('browser_screenshot', { tabId, region });
  assert.equal(regionsMasked, 3, 'The password field and both halves of the split card number must be masked.');
}

export const largePageMasks = {
  id: 'large-page-masks',
  title: 'Capture part of a large page and mask a private field and a split card number',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
