import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocument } from '../../../src/core/scoped-document.js';

const origin = 'https://fixture.test';
const scope = { tabId: 7, documentId: 'doc', origin };
const root = { frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: origin + '/' };

test('document verification requires the active top frame on the shared origin', async () => {
  for (const frames of [
    null,
    [{ ...root, frameId: 1 }],
    [{ ...root, documentId: 'new' }],
    [{ ...root, documentLifecycle: 'cached' }],
    [{ ...root, url: 'https://other.test/' }],
    [{ ...root, url: '' }],
  ]) {
    await assert.rejects(
      verifyDocument(async () => frames, scope),
      /shared page changed/,
      'reject each changed document identity',
    );
  }
  const frames = async (id) => {
    assert.equal(id, scope.tabId, 'look up only the authorized tab');
    return [{ ...root, frameId: 1 }, { ...root, documentLifecycle: 'cached', documentId: 'old' }, root];
  };
  assert.equal(await verifyDocument(frames, scope), root, 'return the verified root when no extra check is needed');
});

test('document verification honors preexisting cancellation and cancellation during an extra scope check', async (t) => {
  const frames = t.mock.fn(async () => [root]);
  const controller = new AbortController();
  controller.abort(new Error('already stopped'));
  await assert.rejects(
    verifyDocument(frames, { ...scope, signal: controller.signal }),
    /already stopped/,
    'cancel before querying the tab',
  );
  assert.equal(frames.mock.callCount(), 0, 'make no browser call after cancellation');
  const abort = new AbortController();
  await assert.rejects(
    verifyDocument(frames, {
      ...scope,
      signal: abort.signal,
      check: () => abort.abort(new Error('scope changed')),
    }),
    /scope changed/,
    'check again before returning the verified document',
  );
});
