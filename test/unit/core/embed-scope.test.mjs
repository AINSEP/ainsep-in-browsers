import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createController } from '../../../src/core/controller/index.js';

test('cross-origin grants bind to the owner and both active documents', async () => {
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
  const before = await controller.call('tab-owner', 'browser_snapshot', { tabId: 7 });
  assert.equal(before.frames.length, 1);
  const [available] = await controller.embeddedFrames(7);
  assert.equal(available.shared, false);
  assert.ok(reads.every(({ documentId }) => documentId === root));
  await controller.shareEmbedded({ tabId: 7, ...available, enabled: true });
  const grant = await controller.call('tab-owner', 'browser_snapshot', { tabId: 7 });
  const ref = grant.frames[1].elements[0].ref;
  assert.equal((await controller.call('tab-owner', 'browser_element', { tabId: 7, ref })).element.label, 'peer-a');
  assert.ok(reads.some((read) => read.documentId === 'peer-a' && read.origin === peer));
  await assert.rejects(controller.call('other-panel', 'browser_element', { tabId: 7, ref }), /not shared/);

  leaf = 'peer-b';
  controller.frameChanged({ tabId: 7, frameId: 2, documentId: leaf });
  assert.equal((await controller.embeddedFrames(7))[0].shared, false);
  await assert.rejects(controller.call('tab-owner', 'browser_element', { tabId: 7, ref }), /Stale/);
  await assert.rejects(controller.shareEmbedded({ tabId: 7, ...available, enabled: true }), /frame changed/);

  const [replacement] = await controller.embeddedFrames(7);
  await controller.shareEmbedded({ tabId: 7, ...replacement, enabled: true });
  await controller.share({ tabId: 7, origin, panel: 'other-panel', owner: 'other-panel', transfer: true });
  assert.equal((await controller.embeddedFrames(7))[0].shared, false);

  await controller.shareEmbedded({ tabId: 7, ...replacement, enabled: true });
  root = 'root-b';
  controller.frameChanged({ tabId: 7, frameId: 0, documentId: root });
  assert.equal((await controller.embeddedFrames(7))[0].shared, false);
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
  });
  controller.connect('sidebar', 'Sidebar');
  await controller.share({ tabId: 7, origin: host, panel: 'sidebar', owner: 'sidebar' });
  const [frame] = await controller.embeddedFrames(7);
  await controller.shareEmbedded({ tabId: 7, ...frame, enabled: true });
  const snapshot = await controller.call('sidebar', 'browser_snapshot', { tabId: 7 });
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
  const allowed = controller.call('sidebar', 'browser_click', { tabId: 7, ref });
  await approve();
  assert.equal((await allowed).dispatched, true);
  covered = true;
  const rejected = assert.rejects(controller.call('sidebar', 'browser_click', { tabId: 7, ref }), /frame is covered/);
  await approve();
  await rejected;
  assert.equal(clicks, 1);
});
