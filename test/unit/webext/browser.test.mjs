import assert from 'node:assert/strict';
import test from 'node:test';
import { createWebExtensionBrowser } from '../../../src/webext/browser.js';

test('the shared browser adapter returns original frame data when constructed without options', async (t) => {
  const frames = [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active' }];
  const getAllFrames = t.mock.fn(async () => frames);
  const adapter = createWebExtensionBrowser({ webNavigation: { getAllFrames } });
  assert.equal(await adapter.frames(7), frames, 'the default mapping preserves the vendor frame list');
  assert.deepEqual(getAllFrames.mock.calls[0].arguments, [{ tabId: 7 }], 'frame lookup targets the requested tab');
});
