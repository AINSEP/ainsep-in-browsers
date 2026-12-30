import assert from 'node:assert/strict';
import test from 'node:test';
import { diffTree, flattenTree } from '../../../../src/core/controller/tree-diff.js';
import { controllerFixture, origin, ref } from './fixture.mjs';

const expired = { failure: { code: 'PAGE_READ_EXPIRED', retryable: true } };
const control = { role: 'button', name: 'Save', ref };
const text = (name) => ({ role: 'text', name });
const node = (name) => ({ depth: 0, node: text(name) });
const receipt = (tree, extra) => ({ tree, refs: [], nodeCount: tree.length, title: 'Fixture', ...extra });

function applyChanges(entries, changes) {
  const current = [...entries];
  for (const { index, deleteCount, nodes } of changes) current.splice(index, deleteCount, ...nodes);
  return current;
}

test('tree splices retain unchanged nodes during a move and apply in order', () => {
  const before = ['First', 'Second', 'Third', 'Fourth'].map(node);
  const after = ['Fourth', 'First', 'New', 'Second', 'Third'].map(node);
  const changes = diffTree(before, after);
  assert.deepEqual(changes, [
    { index: 0, deleteCount: 0, nodes: [node('Fourth')] },
    { index: 2, deleteCount: 0, nodes: [node('New')] },
    { index: 5, deleteCount: 1, nodes: [] },
  ]);
  assert.deepEqual(applyChanges(before, changes), after);
});

test('rows that look alike stay unchanged when a new one appears before them', () => {
  const words = (name) => [node(name), { depth: 1, node: { role: 'InlineTextBox' } }];
  const before = ['First', 'Second', 'Third', 'Fourth', 'Fifth'].flatMap(words);
  const added = words('New');
  assert.deepEqual(diffTree(before, [...added, ...before]), [{ index: 0, deleteCount: 0, nodes: added }]);
  assert.deepEqual(diffTree([...added, ...before], before), [{ index: 0, deleteCount: 2, nodes: [] }]);
});

// The plain table method, as an independent check that the diff keeps as many rows as possible.
function longestCommonLength(before, after) {
  let previous = Array(after.length + 1).fill(0);
  for (const row of before) {
    const current = [0];
    for (const [at, other] of after.entries()) {
      current.push(row.node.name === other.node.name ? previous[at] + 1 : Math.max(previous[at + 1], current[at]));
    }
    previous = current;
  }
  return previous.at(-1);
}

// Applies the splices and checks that none of them deletes a row and inserts the same row again.
function replay(before, changes) {
  const current = [...before];
  let deleted = 0;
  for (const { index, deleteCount, nodes } of changes) {
    const removed = new Set(current.splice(index, deleteCount, ...nodes).map((row) => row.node.name));
    assert.ok(!nodes.some((row) => removed.has(row.node.name)));
    deleted += deleteCount;
  }
  return { current, deleted };
}

test('every diff keeps a longest run of rows and never reinserts a deleted row', () => {
  // Every list of up to five rows drawn from three, so repeated rows meet in every order.
  const lists = [[]];
  for (let at = 0; lists[at].length < 5; at++) {
    for (const name of ['a', 'b', 'c']) lists.push([...lists[at], node(name)]);
  }
  for (const before of lists) {
    for (const after of lists) {
      const unchanged = longestCommonLength(before, after);
      // A pair limit of 0 takes the edit search, which the default keeps for long lists of look-alike rows.
      for (const options of [{}, { pairLimit: 0 }]) {
        const { current, deleted } = replay(before, diffTree(before, after, options));
        assert.deepEqual(current, after);
        assert.equal(deleted, before.length - unchanged);
      }
    }
  }
});

test('a reordered list of distinct rows keeps one of them and moves the others', () => {
  const before = Array.from({ length: 20_000 }, (_, at) => node(`Item ${at}`));
  const after = before.toReversed();
  const { current, deleted } = replay(before, diffTree(before, after));
  assert.deepEqual(current, after);
  assert.equal(deleted, before.length - 1);
});

test('a very long list of look-alike rows reports only its changes', () => {
  const same = (length) => Array.from({ length }, () => node('Same'));
  const before = same(20_000);
  const after = [node('First'), ...same(10_000), node('Middle'), ...same(9999), node('Last')];
  const changes = diffTree(before, after);
  const { current, deleted } = replay(before, changes);
  assert.deepEqual(current, after);
  // One look-alike row gave its place to the middle row.
  assert.equal(deleted, 1);
  assert.deepEqual(
    changes.flatMap(({ nodes }) => nodes),
    [node('First'), node('Middle'), node('Last')],
  );
  assert.deepEqual(diffTree(after, after), []);
  assert.deepEqual(diffTree(same(20_000), same(20_002)), [{ index: 20_000, deleteCount: 0, nodes: same(2) }]);
});

test('incremental reads replace changed fields and return a chainable read ID', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const before = [{ role: 'main', children: [text('Stable'), control, text('Removed')] }];
  const changed = { ...control, name: 'Saved', state: { disabled: true } };
  const after = [{ role: 'main', children: [text('Stable'), changed, text('Added')] }];
  const operations = [];
  browser.runInPage = async (_tabId, _documentId, operation) => {
    operations.push(operation);
    return receipt(operations.length === 1 ? before : after, { refs: [ref] });
  };
  const full = await call('browser_read_page');
  const delta = await call('browser_read_page', { since: full.readId });
  assert.equal(delta.tree, undefined);
  assert.equal(delta.untrustedPageContent, true);
  assert.deepEqual(delta.frames, full.frames);
  assert.notEqual(delta.readId, full.readId);
  assert.deepEqual(delta.changes, [
    {
      index: 2,
      deleteCount: 2,
      nodes: [
        { depth: 1, node: changed },
        { depth: 1, node: text('Added') },
      ],
    },
  ]);
  assert.deepEqual(applyChanges(flattenTree(full.tree), delta.changes), flattenTree(after));
  assert.equal(operations[1].incremental, true);
  assert.deepEqual((await call('browser_read_page', { since: delta.readId })).changes, []);
});

test('a continuation read is refreshed at the saved offset with the same subtree and options', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const operations = [];
  browser.runInPage = async (_tabId, _documentId, operation) => {
    operations.push(operation);
    const box = { x: 4, y: operations.length, width: 20, height: 12 };
    return receipt([{ ...control, box }], {
      refs: [ref],
      nextOffset: operation.ref && !operation.cursor ? 12 : undefined,
    });
  };
  await call('browser_read_page');
  const first = await call('browser_read_page', { ref, includeBoxes: true, filter: 'interactive', depth: 3 });
  const page = await call('browser_read_page', { cursor: first.nextCursor });
  const delta = await call('browser_read_page', { since: page.readId });
  assert.equal(delta.coordinateSpace, 'viewport-css');
  assert.deepEqual(operations[3], {
    kind: 'read-tree',
    budget: 160 * 1024,
    origin,
    snapshotId: delta.readId,
    filter: 'interactive',
    depth: 3,
    boxes: true,
    ref,
    incremental: true,
    offset: 12,
  });
  assert.equal(delta.changes[0].nodes[0].node.box.y, 4);
});

test('an embedded tree expires when its URL or document changes', async (t) => {
  const { browser, call, root, child, state } = await controllerFixture(t);
  browser.runInPage = async () => receipt([]);
  const first = await call('browser_read_page', { frameId: child.frameId });
  const delta = await call('browser_read_page', { since: first.readId });
  assert.deepEqual(delta.changes, []);
  const moved = { ...child, url: child.url + 'moved' };
  browser.runInPage = async () => {
    state.frames = [root, moved];
    return receipt([]);
  };
  await assert.rejects(call('browser_read_page', { since: delta.readId }), expired, 'URL changed during refresh');
  await assert.rejects(call('browser_read_page', { since: delta.readId }), expired, 'URL changed before refresh');
  state.frames = [root, { ...child, documentId: 'new-child' }];
  await assert.rejects(call('browser_read_page', { since: delta.readId }), expired, 'same URL and new document');
});

test('the stable expiry code covers old IDs, new documents and same-document navigation', async (t) => {
  const { browser, call, root, tab, state } = await controllerFixture(t);
  browser.runInPage = async () => receipt([]);
  const full = await call('browser_read_page');
  for (let count = 0; count < 16; count++) await call('browser_read_page');
  await assert.rejects(call('browser_read_page', { since: full.readId }), expired);
  const second = await call('browser_read_page');
  state.frames = [{ ...root, documentId: 'replacement' }];
  await assert.rejects(call('browser_read_page', { since: second.readId }), expired);
  const third = await call('browser_read_page');
  tab.url += '#later';
  state.frames = [{ ...state.frames[0], url: tab.url }];
  await assert.rejects(call('browser_read_page', { since: third.readId }), expired);
});

test('an in-flight replacement and a removed subtree report the same expiry code', async (t) => {
  const { browser, call, state } = await controllerFixture(t);
  browser.runInPage = async () => receipt([control], { refs: [ref] });
  await call('browser_read_page');
  const subtree = await call('browser_read_page', { ref });
  browser.runInPage = async () => ({ expired: true });
  await assert.rejects(call('browser_read_page', { since: subtree.readId }), expired);
  browser.runInPage = async () => {
    state.frames = [];
    throw new Error('The browser could not inject into the document.');
  };
  await assert.rejects(call('browser_read_page', { since: subtree.readId }), expired);
});

test('a probe error in a current document still reports its original error', async (t) => {
  const { browser, call } = await controllerFixture(t);
  browser.runInPage = async () => receipt([]);
  const full = await call('browser_read_page');
  browser.runInPage = async () => {
    throw new Error('The page probe failed.');
  };
  await assert.rejects(call('browser_read_page'), /The page probe failed/);
  await assert.rejects(call('browser_read_page', { since: full.readId }), /The page probe failed/);
});
