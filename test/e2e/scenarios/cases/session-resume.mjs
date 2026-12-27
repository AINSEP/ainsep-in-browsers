import assert from 'node:assert/strict';

export const sessionResume = {
  id: 'session-resume',
  title: 'Continue a session with its key after the client restarts',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run({ mcp, openMcp, openFixture, fixture, waitFor, note }) {
    const first = await openFixture();
    const second = await mcp.call('browser_open', { url: fixture.url('/next') });
    const { sessionKey } = first;
    assert.equal(second.sessionKey, sessionKey, 'The key changed during the session.');

    // The second client has the same name, so the key is all that tells the two apart.
    const restarted = await openMcp();
    await assert.rejects(restarted.call('browser_request_tab', { sessionKey }), /still connected and has its tabs/);
    mcp.close();
    const continued = await waitFor(
      () => restarted.call('browser_request_tab', { sessionKey }),
      'the first client to disconnect',
    );
    assert.equal(continued.sessionKey, sessionKey);
    assert.deepEqual(
      continued.tabs.map(({ tabId, url, shared }) => ({ tabId, url, shared })),
      [
        { tabId: first.tabId, url: fixture.url('/'), shared: true },
        { tabId: second.tabId, url: fixture.url('/next'), shared: true },
      ],
    );
    const { text } = await restarted.call('browser_page_text', { tabId: second.tabId });
    assert.match(text, /Next fixture page/, 'The returned tab cannot be read.');

    const stranger = await openMcp();
    assert.deepEqual(await stranger.call('browser_list_tabs'), { tabs: [], paused: false });
    restarted.close();
    // Every open tab is listed with who uses it, so this shows that the session ended without reading any key.
    await waitFor(async () => {
      const { tabs } = await stranger.call('browser_list_tabs', { all: true });
      return tabs.every(({ sharedWith }) => !sharedWith);
    }, 'the restarted client to disconnect');
    assert.deepEqual(
      await stranger.call('browser_list_tabs'),
      { tabs: [], paused: false },
      'A client without the key got tabs of the ended session.',
    );
    note('A restarted client takes back both tabs with its key. A client with the same name and no key gets none.');
  },
};
