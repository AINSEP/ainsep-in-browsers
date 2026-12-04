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
  const update = t.mock.fn(async () => ({ id: 3, width: 900, height: 700, state: 'normal' }));
  const read = t.mock.fn(async () => ({ id: 3, width: 1280, height: 790, state: 'normal' }));
  const adapter = createWebExtensionBrowser({ tabs: { get }, windows: { update, get: read } });
  assert.deepEqual(await adapter.resizeWindow(7, { width: 1280, height: 800 }), { width: 1280, height: 790 });
  assert.deepEqual(get.mock.calls[0].arguments, [7], 'find the window that holds the shared tab');
  assert.deepEqual(
    update.mock.calls[0].arguments,
    [3, { state: 'normal', width: 1280, height: 800 }],
    'resize the outer window in one update',
  );
  assert.deepEqual(read.mock.calls[0].arguments, [3], 'read the size back after the update');
});

test('the shared browser adapter reports a stable error when the browser refuses a window size', async () => {
  const adapter = createWebExtensionBrowser({
    tabs: { get: async () => ({ id: 7, windowId: 3 }) },
    windows: {
      update: async () => {
        throw new Error('Invalid value for bounds.');
      },
    },
  });
  await assert.rejects(adapter.resizeWindow(7, { width: 7680, height: 4320 }), {
    message: 'The browser refused that window size. Choose a size that fits the screen.',
  });
});

test('history operations use the browser tab API with the requested tab ID', async (t) => {
  const tabs = { goBack: t.mock.fn(), goForward: t.mock.fn(), reload: t.mock.fn() };
  const browser = createWebExtensionBrowser({ tabs });
  for (const name of Object.keys(tabs)) {
    await browser[name](7);
    assert.deepEqual(tabs[name].mock.calls[0].arguments, [7]);
  }
});
