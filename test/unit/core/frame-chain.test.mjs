import assert from 'node:assert/strict';
import test from 'node:test';
import { frameChain } from '../../../src/core/frame-chain.js';

test('frame chains bound their traversal and support frames without parent document IDs', () => {
  const frames = Array.from({ length: 11 }, (_, frameId) => ({
    frameId,
    documentId: String(frameId),
    documentLifecycle: 'active',
    parentFrameId: frameId - 1,
  }));
  assert.deepEqual(frameChain(frames, '10'), [], 'reject ancestry longer than ten documents');
  assert.deepEqual(frameChain(frames, '9'), frames.slice(0, 10).reverse(), 'accept ten active documents');
  const [root, child] = frames;
  assert.deepEqual(
    frameChain([{ ...child, parentDocumentId: root.documentId }], child.documentId),
    [],
    'require the named parent to exist',
  );
});
