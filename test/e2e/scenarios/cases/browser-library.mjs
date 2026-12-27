import assert from 'node:assert/strict';
import { assertOutcome } from './helpers.mjs';

async function seeHistory({ mcp, openFixture, waitFor }) {
  await openFixture('/library-first');
  await openFixture('/library-second');
  const args = { action: 'search_history', query: 'Library fixture', count: 1 };
  const first = await waitFor(async () => {
    const reply = await mcp.call('browser_history', args);
    return reply.entries.length === 1 && reply.nextOffset === 1 && reply;
  }, 'fixture visits to appear in browser history');
  const second = await mcp.call('browser_history', { ...args, offset: first.nextOffset });
  assert.equal(new Set([first.entries[0].url, second.entries[0].url]).size, 2);
  assert.ok(second.entries[0].lastVisitTime >= 0);
}

async function seeBookmarks({ mcp, fixture, panel }) {
  const paths = [fixture.url('/library-first'), fixture.url('/library-second')];
  const parent = await panel.evaluate(`(async () => {
    const api = globalThis.browser ?? globalThis.chrome;
    const folder = await api.bookmarks.create({ title: 'Library scenario fixture' });
    for (const url of ${JSON.stringify(paths)}) {
      await api.bookmarks.create({ parentId: folder.id, title: 'Library bookmark fixture', url });
    }
    return folder.id;
  })()`);
  try {
    const args = { action: 'search_bookmarks', query: 'Library bookmark fixture', count: 1 };
    const first = await assertOutcome(mcp, { name: 'browser_history', args }, ({ entries, nextOffset }) => {
      assert.equal(entries[0].parentId, parent);
      assert.equal(entries[0].folder, 'Library scenario fixture');
      assert.equal(nextOffset, 1);
    });
    const second = await mcp.call('browser_history', { ...args, offset: first.nextOffset });
    assert.deepEqual([first.entries[0].url, second.entries[0].url].sort(), paths.sort());
  } finally {
    await panel.evaluate(`(globalThis.browser ?? globalThis.chrome).bookmarks.removeTree(${JSON.stringify(parent)})`);
  }
}

export const browserLibrary = {
  id: 'browser-library',
  title: 'Find and paginate browser visits and bookmarks',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  async run(context) {
    await seeHistory(context);
    await seeBookmarks(context);
  },
};
