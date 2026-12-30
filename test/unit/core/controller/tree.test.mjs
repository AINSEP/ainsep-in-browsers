import assert from 'node:assert/strict';
import test from 'node:test';
import { controllerFixture, origin, otherOrigin, tabId } from './fixture.mjs';

const id = (sequence) => `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`;

function treeReads(browser, pages) {
  const operations = [];
  browser.runInPage = async (_tabId, documentId, operation) => {
    operations.push({ documentId, ...operation });
    const { refs = [], ...page } = pages.shift() ?? {};
    return {
      title: documentId,
      tree: [{ role: 'text', name: documentId }],
      nodeCount: 1,
      ...page,
      refs: refs.map((index) => `${operation.snapshotId}:${index}`),
    };
  };
  return operations;
}

test('a page tree read registers references and continues with a cursor in the same document', async (t) => {
  const { browser, state, root, child, call } = await controllerFixture(t);
  const local = { ...child, frameId: 4, documentId: 'local', url: origin + '/frame' };
  state.frames = [
    root,
    child,
    local,
    { ...local, frameId: 5, documentId: undefined },
    { ...local, frameId: 6, documentId: 'detached', parentFrameId: 99 },
  ];
  const operations = treeReads(browser, [{ refs: [1, 2], nextOffset: 2 }, { refs: [1], truncated: true }, {}, {}]);
  const first = await call('browser_read_page');
  const firstId = operations[0].snapshotId;
  assert.deepEqual(first, {
    tabId,
    untrustedPageContent: true,
    url: root.url,
    title: 'root',
    tree: [{ role: 'text', name: 'root' }],
    readId: firstId,
    nodeCount: 1,
    nextCursor: `${firstId}:2`,
    frameId: 0,
    frames: [
      { frameId: child.frameId, url: child.url },
      { frameId: 4, url: local.url },
    ],
  });
  assert.deepEqual(operations[0], {
    documentId: 'root',
    kind: 'read-tree',
    budget: 160 * 1024,
    origin,
    snapshotId: firstId,
    filter: 'all',
  });

  const next = await call('browser_read_page', { cursor: first.nextCursor });
  assert.deepEqual(operations[1].cursor, { id: firstId, offset: 2 }, 'continue the stored read');
  assert.notEqual(operations[1].snapshotId, firstId, 'number the next references under a new id');
  const embedded = await call('browser_read_page', { cursor: next.nextCursor });
  assert.equal(embedded.frameId, child.frameId);
  const last = await call('browser_read_page', { cursor: embedded.nextCursor });
  assert.equal(last.frameId, local.frameId);
  assert.equal(last.nextCursor, undefined);
  assert.equal(next.frames, undefined, 'list frames only on the first page of a main document read');
  assert.equal(next.truncated, true);

  const subtreeReads = treeReads(browser, []);
  const subtree = await call('browser_read_page', { ref: `${firstId}:2`, filter: 'interactive', depth: 3 });
  assert.deepEqual(subtreeReads[0].ref, `${firstId}:2`, 'start from a reference registered by the first page');
  assert.equal(subtree.url, root.url);
  assert.equal(subtree.frames, undefined);
  assert.equal((await call('browser_read_page', { cursor: first.nextCursor })).url, root.url, 'a newer read keeps it');
  assert.equal((await call('browser_read_page', { ref: `${firstId}:2` })).url, root.url);
});

test('tree boxes are translated from nested frames into the shared viewport and kept across cursors', async (t) => {
  const { browser, child, state, call } = await controllerFixture(t);
  const grand = {
    ...child,
    frameId: 4,
    parentFrameId: child.frameId,
    parentDocumentId: child.documentId,
    documentId: 'grand',
    url: otherOrigin + '/nested',
  };
  state.frames = [state.frames[0], child, grand];
  const box = { x: 5, y: 6, width: 20, height: 10 };
  const tree = [{ role: 'group', children: [{ role: 'button', name: 'Go', box }] }];
  const operations = treeReads(browser, [
    { refs: [], tree, nextOffset: 1 },
    { refs: [] },
    { refs: [] },
    { refs: [], tree: structuredClone(tree) },
  ]);
  const requests = [];
  browser.frameGeometry = async (_tabId, documentId, operation) => {
    requests.push({ documentId, ...operation });
    if (operation.kind === 'parent-index') return { index: 0 };
    return documentId === child.documentId ? { x: 20, y: 10 } : { x: 100, y: 50 };
  };
  const first = await call('browser_read_page', { frameId: grand.frameId, includeBoxes: true });
  assert.equal(operations[0].boxes, true);
  assert.equal(first.coordinateSpace, 'viewport-css');
  assert.deepEqual(first.tree[0].children[0].box, { x: 125, y: 66, width: 20, height: 10 });
  const frameKinds = requests.map(({ documentId, kind }) => [documentId, kind]);
  const expectedRequests = [
    [grand.documentId, 'parent-index'],
    [child.documentId, 'owner-origin'],
    [child.documentId, 'parent-index'],
    [state.frames[0].documentId, 'owner-origin'],
  ];
  assert.deepEqual(frameKinds, expectedRequests, 'translate through every frame without an interaction grant');
  const next = await call('browser_read_page', { cursor: first.nextCursor });
  assert.equal(operations[1].boxes, true, 'a continuation keeps the box option');
  assert.equal(next.coordinateSpace, 'viewport-css');
  const frameRequests = requests.length;
  await call('browser_read_page', { frameId: 0, includeBoxes: true });
  assert.equal(operations[2].boxes, true);
  assert.equal(requests.length, frameRequests, 'the main document needs no frame translation');
  browser.frameGeometry = async () => {
    throw new Error('The embedded frame is hidden or transformed.');
  };
  const unplaced = await call('browser_read_page', { frameId: grand.frameId, includeBoxes: true });
  assert.equal(unplaced.coordinateSpace, 'frame-css', 'a frame that cannot be placed keeps its own coordinates');
  assert.deepEqual(unplaced.tree[0].children[0].box, box);
  const again = await call('browser_read_page', { cursor: first.nextCursor });
  assert.equal(again.coordinateSpace, 'frame-css', 'an earlier cursor still works after newer reads');
});

test('page tree reads pass filters, depth and element starts, and expire after a snapshot', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const operations = treeReads(browser, [{ refs: [1] }, {}, { nextOffset: 1 }]);
  await call('browser_read_page', { filter: 'interactive', depth: 2 });
  const ref = `${operations[0].snapshotId}:1`;
  assert.equal(operations[0].filter, 'interactive');
  assert.equal(operations[0].depth, 2);
  await call('browser_read_page', { ref });
  assert.equal(operations[1].ref, ref, 'start from the referenced element');
  assert.equal(operations[1].filter, 'all');
  await assert.rejects(call('browser_read_page', { cursor: `${id(77)}:1` }), /read expired/);
  const paged = await call('browser_read_page');
  browser.runInPage = async () => ({ title: 'Snapshot', elements: [] });
  await call('browser_snapshot');
  await assert.rejects(
    call('browser_read_page', { cursor: paged.nextCursor }),
    /read expired/,
    'a snapshot replaced refs',
  );
});

test('page tree reads target shared embedded frames by frame ID, reference and cursor', async (t) => {
  const { browser, root, child, call } = await controllerFixture(t);
  const operations = treeReads(browser, [{ refs: [1], nextOffset: 1 }, {}, {}]);
  const embedded = await call('browser_read_page', { frameId: child.frameId });
  assert.equal(operations[0].documentId, child.documentId);
  assert.equal(operations[0].origin, otherOrigin);
  assert.equal(embedded.url, child.url);
  assert.equal(embedded.frames, undefined);
  const ref = `${operations[0].snapshotId}:1`;
  await call('browser_read_page', { cursor: embedded.nextCursor });
  assert.equal(operations[1].documentId, child.documentId, 'continue in the embedded document');
  browser.hasAccess = async (url) => url.origin !== otherOrigin;
  await assert.rejects(call('browser_read_page', { ref }), /frame is no longer readable/);
  browser.hasAccess = async () => true;
  await call('browser_read_page', { ref });
  assert.equal(operations[2].documentId, child.documentId, 'start from an embedded element');

  browser.hasAccess = async () => true;
  treeReads(browser, []);
  const main = await call('browser_read_page', { frameId: root.frameId });
  assert.equal(main.url, root.url, 'frame 0 is the main document');
});

test('a page tree read rejects a same-origin frame detached during the read', async (t) => {
  const { browser, state, root, call } = await controllerFixture(t);
  const local = { frameId: 4, parentFrameId: 0, parentDocumentId: 'root', documentId: 'local' };
  Object.assign(local, { documentLifecycle: 'active', url: origin + '/frame' });
  state.frames = [root, local];
  const operations = treeReads(browser, [{ refs: [1] }]);
  await call('browser_read_page', { frameId: local.frameId });
  assert.equal(operations[0].origin, origin);
  const ref = `${operations[0].snapshotId}:1`;
  const frames = browser.frames;
  browser.runInPage = async () => {
    state.frames = [root];
    let calls = 0;
    browser.frames = async () => (calls++ === 0 ? frames() : undefined);
    return { title: 'Local', tree: [], nodeCount: 0, refs: [] };
  };
  await assert.rejects(call('browser_read_page', { ref }), /embedded document changed/);
});

test('a tree reply fits in an MCP message with long document and frame URLs', async (t) => {
  const { browser, state, root, child, call, tab } = await controllerFixture(t);
  tab.url = root.url = origin + '/' + 'a'.repeat(500_000);
  state.frames = [
    root,
    { ...child, frameId: 4, documentId: 'local', url: origin + '/frame' },
    { ...child, frameId: 5, documentId: 'long', url: origin + '/' + 'b'.repeat(500_000) },
  ];
  treeReads(browser, [{ tree: [{ role: 'text', name: '"'.repeat(30_000) }] }]);
  const result = await call('browser_read_page');
  assert.equal(result.truncated, true);
  assert.ok(result.url.startsWith(origin + '/'), 'a clipped URL still identifies the source site');
  assert.ok(root.url.startsWith(result.url));
  assert.ok(result.url.length < root.url.length);
  assert.deepEqual(result.frames, [{ frameId: 4, url: origin + '/frame' }]);
  const envelope = {
    jsonrpc: '2.0',
    id: 'tree',
    result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) < 1024 * 1024);
});

test('a fresh tree read preserves snapshot refs and tree refs from other documents', async (t) => {
  const { browser, state, root, child, call } = await controllerFixture(t);
  const local = { ...child, frameId: 4, documentId: 'local', url: origin + '/frame' };
  state.frames = [root, local];
  const snapshot = await call('browser_snapshot');
  const snapshotRef = snapshot.frames[0].elements[0].ref;
  const operations = treeReads(browser, [{ refs: [1] }, { refs: [1], nextOffset: 1 }, { refs: [1] }]);
  await call('browser_read_page', { frameId: local.frameId });
  const frameRef = `${operations[0].snapshotId}:1`;
  const firstRootRead = await call('browser_read_page', { ref: snapshotRef });
  assert.equal(firstRootRead.url, root.url);
  assert.equal(firstRootRead.nextCursor, `${operations[1].snapshotId}:1`);
  // A new root read revokes neither the earlier cursor nor previously issued element refs.
  await call('browser_read_page', { frameId: 0 });
  assert.equal((await call('browser_read_page', { cursor: firstRootRead.nextCursor })).url, root.url);
  await assert.rejects(call('browser_read_page', { cursor: `${id(99)}:1` }), /read expired/);
  assert.equal((await call('browser_read_page', { ref: snapshotRef })).url, root.url);
  assert.equal((await call('browser_read_page', { ref: frameRef })).url, local.url);
});

test('page tree refuses a stale ref and a frame without host access', async (t) => {
  const { browser, child, call } = await controllerFixture(t);
  browser.hasAccess = async (url) => url.origin !== otherOrigin;
  await assert.rejects(call('browser_read_page', { ref: `${id(99)}:1` }), /Stale or unknown/);
  await assert.rejects(call('browser_read_page', { frameId: child.frameId }), /frame is no longer readable/);
});

test('engine reads select the optional port and keep the source on both kinds of continuation', async (t) => {
  const { browser, state, root, child, call } = await controllerFixture(t);
  state.frames = [root, child];
  const operations = treeReads(browser, [{ refs: [1], nextOffset: 1 }, { refs: [2] }, { refs: [3] }]);
  const capture = t.mock.fn((scope, operation) => browser.runInPage(scope.tabId, scope.documentId, operation));
  browser.readAccessibilityTree = capture;
  const request = new AbortController();
  const first = await call('browser_read_page', { source: 'engine' }, request.signal);
  assert.equal(first.source, 'engine');
  assert.match(first.refSupport, /Only nodes with a ref/);
  assert.equal(capture.mock.calls.length, 1);
  assert.equal(capture.mock.calls[0].arguments[0].documentId, root.documentId);
  assert.equal(capture.mock.calls[0].arguments[0].frameId, 0);
  request.abort();
  assert.equal(capture.mock.calls[0].arguments[0].signal.reason, request.signal.reason);
  const second = await call('browser_read_page', { cursor: first.nextCursor });
  assert.equal(second.source, 'engine');
  assert.equal(capture.mock.calls.length, 1);
  assert.deepEqual(operations[1].cursor, { id: operations[0].snapshotId, offset: 1 });
  const third = await call('browser_read_page', { cursor: second.nextCursor });
  assert.equal(third.source, 'engine');
  assert.equal(capture.mock.calls[1].arguments[0].documentId, child.documentId);
  assert.equal(capture.mock.calls[1].arguments[0].frameId, child.frameId);
  assert.equal((await call('browser_read_page', { source: 'dom' })).source, undefined);
});

test('a refresh of an engine read captures the engine tree again and reports its changes', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const operations = treeReads(browser, [
    { refs: [1] },
    { tree: [{ role: 'button', name: 'Added' }] },
    { expired: true },
  ]);
  const capture = t.mock.fn((scope, operation) => browser.runInPage(scope.tabId, scope.documentId, operation));
  browser.readAccessibilityTree = capture;
  const first = await call('browser_read_page', { source: 'engine', frameId: 0 });
  const second = await call('browser_read_page', { since: first.readId });
  assert.equal(capture.mock.calls.length, 2, 'a refresh must not diff a DOM read against an engine baseline');
  assert.equal(operations[1].incremental, true);
  assert.equal(second.source, 'engine');
  assert.match(second.refSupport, /Only nodes with a ref/);
  assert.equal(second.tree, undefined);
  assert.deepEqual(second.changes, [
    { index: 0, deleteCount: 1, nodes: [{ depth: 0, node: { role: 'button', name: 'Added' } }] },
  ]);
  await assert.rejects(call('browser_read_page', { since: second.readId }), (error) => {
    assert.equal(error.failure.code, 'PAGE_READ_EXPIRED');
    return true;
  });
});

test('a missing engine port returns an unsupported capability without reading a DOM tree', async (t) => {
  const { browser, call } = await controllerFixture(t);
  const operations = treeReads(browser, []);
  await assert.rejects(call('browser_read_page', { source: 'engine' }), (error) => {
    assert.equal(error.failure.code, 'UNSUPPORTED_CAPABILITY');
    assert.match(error.message, /engine accessibility tree is unavailable/);
    return true;
  });
  assert.equal(operations.length, 0);
});
