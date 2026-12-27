import assert from 'node:assert/strict';

// The .invalid domain never resolves, so the failure needs no network.
const unresolved = 'http://nosuch.invalid/';

export const openSeveralPages = {
  id: 'open-several-pages',
  title: 'Open and read several pages in one call, one of which cannot be loaded',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, fixture, note }) {
    const urls = [fixture.url('/next'), unresolved, fixture.url('/signed-in'), fixture.url('/redirect')];
    const { complete, entries } = await mcp.call('browser_open', { urls, read: 'text' });
    assert.equal(complete, false, 'The page that cannot be loaded was reported as read.');
    assert.deepEqual(
      entries.map(({ page }) => page),
      [1, 2, 3, 4],
    );
    const [next, failed, account, redirected] = entries;
    assert.match(next.text, /Next fixture page/);
    assert.match(account.text, /Welcome to the fixture account/);
    assert.equal(redirected.url, fixture.url('/next'), 'The redirected page kept its old address.');
    assert.match(redirected.text, /Next fixture page/);
    assert.match(failed.error, /^The page could not be loaded/, `Unexpected entry: ${JSON.stringify(failed)}`);

    const { tabs } = await mcp.call('browser_list_tabs');
    const shared = tabs.map(({ tabId }) => tabId);
    for (const { tabId } of [next, account, redirected]) assert.ok(shared.includes(tabId), 'A page is not shared.');
    const markdown = await mcp.call('browser_open', { url: urls[0], read: 'markdown' });
    assert.match(markdown.text, /^# Next fixture page/m);
    note('Four addresses open in one call. Three are read, and the one that fails says why.');
  },
};
