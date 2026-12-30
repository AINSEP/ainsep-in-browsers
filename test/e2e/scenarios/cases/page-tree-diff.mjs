import assert from 'node:assert/strict';
import { waitForPage } from './helpers.mjs';

function flatten(nodes, depth = 0) {
  return nodes.flatMap(({ children = [], ...node }) => [{ depth, node }, ...flatten(children, depth + 1)]);
}

async function changeForm(page) {
  await page.evaluate(`(() => {
    document.querySelector('#name').value = 'Updated contact';
    document.querySelector('#email').remove();
    document.querySelector('#password').value = 'fixture-password-marker';
    const button = document.createElement('button');
    button.textContent = 'Extra action';
    document.querySelector('form').prepend(button);
  })()`);
}

async function verifyChanges(mcp, { tabId, page }) {
  const args = { tabId, frameId: 0, filter: 'interactive' };
  const first = await mcp.call('browser_read_page', args);
  await changeForm(page);
  const delta = await mcp.call('browser_read_page', { tabId, since: first.readId });
  assert.equal(delta.tree, undefined);
  const changed = JSON.stringify(delta.changes);
  assert.match(changed, /Updated contact/);
  assert.match(changed, /Extra action/);
  assert.doesNotMatch(changed, /fixture-password-marker/);
  const entries = flatten(first.tree);
  for (const { index, deleteCount, nodes } of delta.changes) entries.splice(index, deleteCount, ...nodes);
  assert.deepEqual(entries, flatten((await mcp.call('browser_read_page', args)).tree));
  assert.deepEqual((await mcp.call('browser_read_page', { tabId, since: delta.readId })).changes, []);
  return delta.readId;
}

async function run({ mcp, openFixture, fixture, waitFor }) {
  const tab = await openFixture('/form');
  const since = await verifyChanges(mcp, tab);
  const { tabId, page } = tab;
  const url = fixture.url('/next');
  await mcp.call('browser_navigate', { tabId, url });
  await waitForPage({ page, waitFor }, url);
  const expired = await mcp.callRaw('browser_read_page', { tabId, since });
  assert.equal(expired.isError, true);
  assert.deepEqual(expired.structuredContent, { code: 'PAGE_READ_EXPIRED', retryable: true });
}

export const pageTreeDiff = {
  id: 'page-tree-diff',
  title: 'Refresh an accessibility tree and expire its read ID on navigation',
  browsers: ['chrome', 'firefox'],
  dpr: [1],
  run,
};
