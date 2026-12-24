import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createController } from '../../../src/core/controller/index.js';

test('a shared tab covers its cross-origin frames until their documents change', async () => {
  const origin = 'https://host.test';
  const peer = 'https://peer.test';
  const urls = { root: `${origin}/`, child: `${peer}/` };
  let root = 'root-a';
  let leaf = 'peer-a';
  const reads = [];
  const controller = createController({
    browser: {
      tab: async () => ({ id: 7, url: urls.root }),
      hasAccess: async () => true,
      frames: async () => [
        { frameId: 0, documentId: root, documentLifecycle: 'active', url: urls.root },
        { frameId: 2, parentFrameId: 0, parentDocumentId: root, documentId: leaf, documentLifecycle: 'active', url: urls.child },
      ],
      runInPage: async (_tabId, documentId, operation) => {
        reads.push({ documentId, origin: operation.origin });
        if (operation.kind === 'snapshot') {
          return { title: documentId, elements: [{ ref: operation.snapshotId + ':1', role: 'button', label: documentId }], omitted: false };
        }
        return { role: 'button', label: documentId };
      },
    },
  });
  controller.connect('tab-owner', 'Owner');
  controller.connect('other-panel', 'Other panel');
  await controller.share({ tabId: 7, origin, panel: 'tab-owner', owner: 'tab-owner' });
  const snapshot = await controller.call('tab-owner', 'browser_snapshot', { args: { tabId: 7 } });
  const ref = snapshot.frames[1].elements[0].ref;
  assert.equal((await controller.call('tab-owner', 'browser_element', { args: { tabId: 7, ref } })).element.label, 'peer-a');
  assert.deepEqual(reads, [
    { documentId: root, origin },
    { documentId: 'peer-a', origin: peer },
    { documentId: 'peer-a', origin: peer },
  ], 'the snapshot and ref read both use the embedded document');
  await assert.rejects(controller.call('other-panel', 'browser_element', { args: { tabId: 7, ref } }), /not shared/);

  leaf = 'peer-b';
  controller.frameChanged({ tabId: 7, frameId: 2, documentId: leaf });
  await assert.rejects(controller.call('tab-owner', 'browser_element', { args: { tabId: 7, ref } }), /Stale/);
  const next = await controller.call('tab-owner', 'browser_snapshot', { args: { tabId: 7 } });
  assert.deepEqual(next.frames.map(({ title }) => title), [root, leaf], 'the replacement document needs no new share');

  await controller.share({ tabId: 7, origin, panel: 'other-panel', owner: 'other-panel', transfer: true });
  await assert.rejects(controller.call('tab-owner', 'browser_snapshot', { args: { tabId: 7 } }), /not shared/);
});

test('an approved embedded click still needs a verified path through its parent', async () => {
  const host = 'https://host.test';
  const peer = 'https://peer.test';
  const active = { id: 7, url: host + '/' };
  const point = { x: 12, y: 30 };
  let covered = false;
  let clicks = 0;
  const controller = createController({
    browser: {
      tab: async () => active,
      hasAccess: async () => true,
      frames: async () => [
        { frameId: 0, documentId: 'main', documentLifecycle: 'active', url: active.url },
        { frameId: 2, parentFrameId: 0, parentDocumentId: 'main', documentId: 'child', documentLifecycle: 'active', url: peer + '/' },
      ],
      runInPage: async (_id, documentId, operation) => {
        if (operation.kind === 'snapshot') {
          return { title: documentId, elements: [{ ref: operation.snapshotId + ':1', role: 'button', label: documentId }], omitted: false };
        }
        assert.equal(documentId, 'child');
        assert.equal(operation.origin, peer);
        if (operation.kind === 'inspect') return { label: 'Child button', role: 'button', signature: 'same' };
        if (operation.kind === 'pointer-point') {
          assert.equal(operation.frameLocal, true);
          assert.equal(operation.forAct, true);
          return point;
        }
        assert.equal(operation.kind, 'act');
        assert.deepEqual(operation.requireLocalPoint, point);
        clicks++;
        return { dispatched: true };
      },
      frameGeometry: async (_id, documentId, operation) => {
        if (documentId === 'child') {
          assert.deepEqual(operation, { kind: 'parent-index', origin: peer });
          return { index: 0 };
        }
        assert.deepEqual(operation, { kind: 'owner-point', origin: host, index: 0, point });
        if (covered) throw new Error('The embedded frame is covered.');
        return { x: point.x + 10, y: point.y + 40 };
      },
    },
  }, { reviewActions: true });
  controller.connect('sidebar', 'Sidebar');
  await controller.share({ tabId: 7, origin: host, panel: 'sidebar', owner: 'sidebar' });
  const snapshot = await controller.call('sidebar', 'browser_snapshot', { args: { tabId: 7 } });
  const ref = snapshot.frames[1].elements[0].ref;

  async function approve() {
    for (let attempt = 0; attempt < 100; attempt++) {
      const [review] = controller.stateFor('sidebar', active).approvals;
      if (review) {
        assert.equal(review.origin, peer);
        controller.finishApproval(review.id, true);
        return;
      }
      await delay(5);
    }
    assert.fail('The action did not request approval.');
  }
  const allowed = controller.call('sidebar', 'browser_click', { args: { tabId: 7, ref } });
  await approve();
  assert.equal((await allowed).dispatched, true);
  covered = true;
  const rejected = assert.rejects(controller.call('sidebar', 'browser_click', { args: { tabId: 7, ref } }), /frame is covered/);
  await approve();
  await rejected;
  assert.equal(clicks, 1);
});

async function embeddedFixture(t, nativeInput) {
  const owner = 'fixture-panel';
  const tab = { id: 7, url: 'https://host.test/' };
  const root = { frameId: 0, documentId: 'root', documentLifecycle: 'active', url: tab.url };
  const leaves = Array.from({ length: 6 }, (_, index) => ({
    frameId: index + 1,
    parentFrameId: root.frameId,
    parentDocumentId: root.documentId,
    documentId: 'leaf-' + index,
    documentLifecycle: 'active',
    url: 'https://peer.test/leaf-' + index,
  }));
  const browser = {
    tab: async () => tab,
    hasAccess: async () => true,
    frames: async () => [root, ...leaves],
  };
  // Page reads settle in microtasks, so an immediate callback expires only the reads that never answer.
  const timers = { setTimeout: globalThis.setImmediate, clearTimeout: globalThis.clearImmediate };
  const controller = createController({ browser, nativeInput }, { reviewActions: true, ...timers });
  t.after(() => controller.stop());
  controller.connect(owner, 'Fixture sidebar');
  await controller.share({ tabId: tab.id, origin: new URL(tab.url).origin, owner, panel: owner });
  const call = (name, args = {}) => controller.call(owner, name, { args: { tabId: tab.id, ...args } });
  async function approval() {
    for (let attempt = 0; attempt < 50; attempt++) {
      const [review] = controller.stateFor(owner, tab).approvals;
      if (review) return review;
      await setImmediate();
    }
    assert.fail('The embedded action did not request approval.');
  }
  return { controller, browser, root, leaves, call, approval, tab };
}

test('snapshot skips failed embedded reads and propagates a main-document failure', async (t) => {
  const { browser, leaves, root, call } = await embeddedFixture(t);
  let failing = leaves.map(({ documentId }) => documentId);
  const failure = new Error('Document read failed');
  browser.runInPage = async (_tabId, documentId) => {
    if (failing.includes(documentId)) throw failure;
    return { title: documentId, elements: [] };
  };
  const snapshot = await call('browser_snapshot');
  assert.deepEqual(snapshot.frames.map(({ title }) => title), [root.documentId], 'keep the successful main read');
  assert.equal(snapshot.skippedFrames, leaves.length, 'count the failing frames as skipped');
  failing = [root.documentId];
  await assert.rejects(call('browser_snapshot'), (error) => error === failure, 'propagate the original main error');
});

test('a snapshot leaves out empty and unanswering frames and keeps six useful documents', async (t) => {
  const { browser, leaves, root, call } = await embeddedFixture(t);
  const [empty, stalled] = leaves;
  browser.runInPage = async (_tabId, documentId, operation) => {
    if (documentId === stalled.documentId) return new Promise(() => {});
    const elements = documentId === empty.documentId ? [] : [{ ref: operation.snapshotId + ':1', label: documentId }];
    return { title: documentId, elements };
  };
  const titles = ({ frames }) => frames.map(({ title }) => title);
  const useful = [root, ...leaves.slice(2)].map(({ documentId }) => documentId);
  const snapshot = await call('browser_snapshot');
  assert.deepEqual(titles(snapshot), useful, 'read the frames that hold something to use');
  assert.equal(snapshot.skippedFrames, 2);

  leaves.push({ ...empty, frameId: 8, documentId: 'leaf-6' }, { ...empty, frameId: 9, documentId: 'local', url: 'https://host.test/own' });
  const crowded = await call('browser_snapshot');
  assert.deepEqual(titles(crowded), [root.documentId, 'local', ...useful.slice(1)], "keep the page's own frame ahead of other sites");
  assert.equal(crowded.skippedFrames, 3);
});

test('a snapshot rejects refs that were invalidated during its final read', async (t) => {
  const { controller, browser, call, root, tab } = await embeddedFixture(t);
  browser.runInPage = async () => {
    controller.frameChanged({ tabId: tab.id, frameId: root.frameId, documentId: root.documentId });
    return { title: 'Old refs', elements: [] };
  };
  await assert.rejects(
    call('browser_snapshot'),
    { message: 'The page changed during the snapshot.' },
    'check the identity of the snapshot refs again before returning',
  );
});

test('verify resolves both embedded text scopes and embedded references', async (t) => {
  const { browser, leaves, call, tab } = await embeddedFixture(t);
  const frame = leaves[0];
  const probes = [];
  browser.runInPage = async (_tabId, documentId, operation) => {
    if (operation.kind === 'snapshot')
      return { title: documentId, elements: [{ ref: operation.snapshotId + ':1', label: 'Options' }] };
    probes.push({ documentId, ...operation });
    return { matched: true };
  };
  const { frames } = await call('browser_snapshot');
  const [{ ref }] = frames[1].elements;
  assert.deepEqual(await call('browser_verify', { ref, condition: 'visible' }),
    { tabId: tab.id, condition: 'visible', conditionMet: true }, 'verify a reference in its embedded document');
  await call('browser_verify', { query: 'Options', condition: 'text_present', frameId: frame.frameId });
  assert.deepEqual(probes, [
    { documentId: frame.documentId, origin: 'https://peer.test', kind: 'verify-ref', ref, condition: 'visible', value: undefined },
    { documentId: frame.documentId, origin: 'https://peer.test', kind: 'wait-probe', query: 'Options' },
  ], 'use the embedded document and its origin for both probes');
  leaves.shift();
  await assert.rejects(
    call('browser_verify', { ref, condition: 'visible' }),
    { message: 'That embedded document is no longer active.' },
    'reject a reference whose frame has gone',
  );
});

test('an approved drag maps an embedded destination after probing both refs', async (t) => {
  const local = { x: 8, y: 12 };
  const mapped = { x: 108, y: 112 };
  const { controller, browser, leaves, call, approval } = await embeddedFixture(t, {
    async pointer({ check, start, end, gesture }) {
      assert.equal(gesture, undefined, 'send the drag through the two-point path');
      await check();
      assert.deepEqual(await start(true), local, 'use the main document point directly');
      assert.deepEqual(await end(true), mapped, 'map the embedded point onto the main document');
      return { dispatched: true };
    },
  });
  const [child] = leaves;
  browser.runInPage = async (_tabId, documentId, operation) => {
    if (operation.kind === 'snapshot')
      return { title: documentId, elements: [{ ref: operation.snapshotId + ':1' }] };
    if (operation.kind === 'pointer-inspect') return { label: documentId, signature: documentId };
    assert.equal(operation.kind, 'pointer-point', 'resolve the approved pointer target');
    assert.equal(operation.signature, documentId, 'recheck the inspected target');
    assert.equal(operation.frameLocal, documentId === child.documentId, 'request frame-local coordinates when embedded');
    return local;
  };
  browser.frameGeometry = async (_tabId, _documentId, operation) => {
    if (operation.kind === 'parent-index') return { index: 0 };
    assert.equal(operation.kind, 'owner-point', 'verify the point through the parent');
    assert.deepEqual(operation.point, local, 'map the point from the embedded document');
    return mapped;
  };
  const { frames } = await call('browser_snapshot');
  const [source, destination] = frames.map(({ elements }) => elements[0].ref);
  await assert.rejects(
    call('browser_drag', { ref: source, targetRef: destination.replace(/:1$/, ':2') }),
    { message: 'Stale or unknown element reference. Take a fresh snapshot.' },
    'reject a stale destination before requesting approval',
  );
  const drag = call('browser_drag', { ref: source, targetRef: destination });
  const review = await approval();
  assert.equal(review.description, 'Drag “root” onto “leaf-0” on https://peer.test', 'show the embedded origin in review');
  controller.finishApproval(review.id, true);
  assert.equal((await drag).dispatched, true, 'dispatch the reviewed drag');
});
