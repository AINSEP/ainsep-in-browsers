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

test('the shared browser adapter restores a normal window state while resizing the tab window', async (t) => {
  const get = t.mock.fn(async () => ({ id: 7, windowId: 3 }));
  const update = t.mock.fn(async () => ({ id: 3, width: 1280, height: 790, state: 'normal' }));
  const adapter = createWebExtensionBrowser({ tabs: { get }, windows: { update } });
  assert.deepEqual(await adapter.resizeWindow(7, { width: 1280, height: 800 }), { width: 1280, height: 790 });
  assert.deepEqual(get.mock.calls[0].arguments, [7], 'find the window that holds the shared tab');
  assert.deepEqual(
    update.mock.calls[0].arguments,
    [3, { state: 'normal', width: 1280, height: 800 }],
    'resize the outer window in one update',
  );
});
