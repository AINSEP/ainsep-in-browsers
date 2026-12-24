import assert from 'node:assert/strict';

const streams = [
  ['a server-sent event stream', "new EventSource('/events').onmessage = () => { window.streamOpen = true; }"],
  [
    'a WebSocket',
    "new WebSocket(location.origin.replace('http', 'ws') + '/socket').onopen = () => { window.streamOpen = true; }",
  ],
  ['a long poll', "(window.streamOpen = true, fetch('/held'))"],
];

async function waitWithStream(session, [name, open]) {
  const { mcp, waitFor, openFixture } = session;
  const { tabId, page } = await openFixture('/form');
  await page.evaluate(`void (${open})`);
  await waitFor(() => page.evaluate('window.streamOpen === true'), `${name} to open`);
  const receipt = await mcp.call('browser_wait', { tabId, until: 'network_idle', timeoutMs: 10_000 });
  const { openRequests = 0, ...rest } = receipt;
  assert.deepEqual(rest, { tabId, until: 'network_idle', conditionMet: true }, `${name} blocked network idle`);
  return `${name}: ${openRequests}`;
}

export const openStreams = {
  id: 'open-streams',
  title: 'Reach network idle on pages that keep a stream, socket or long poll open',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(session) {
    const counts = [];
    for (const stream of streams) counts.push(await waitWithStream(session, stream));
    // A browser may end a socket's request at its handshake, so only the other two are always counted.
    assert.match(counts[0], /: 1$/);
    assert.match(counts[2], /: 1$/);
    session.note(`Open requests left out of network idle. ${counts.join('. ')}.`);
  },
};
