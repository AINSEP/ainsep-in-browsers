import assert from 'node:assert/strict';
import test from 'node:test';
import { createController } from '../../../../src/core/controller/index.js';

const tab = { id: 7, windowId: 3, url: 'https://fixture.test/report' };
const protectedTab = { ...tab, url: 'chrome://settings/' };
const image = { mimeType: 'image/png', data: 'AQID' };

function fixture(t, initial = tab) {
  const state = { active: initial, allowed: true, observe: true };
  const screenshot = t.mock.fn(async () => image);
  const captureVisiblePicture = t.mock.fn(async () => image);
  const browser = {
    activeTab: async () => state.active,
    frames: async () =>
      state.frames ??
      (state.observe ? [{ documentId: 'main', documentLifecycle: 'active', frameId: 0, url: tab.url }] : []),
    hasAccess: async () => state.allowed,
    captureVisiblePicture,
  };
  const controller = createController({ browser, capture: { screenshot } });
  return { controller, state, screenshot, captureVisiblePicture };
}

test('ordinary page pictures use the existing exact-document capture and generate a readable artifact', async (t) => {
  const { controller, state, screenshot, captureVisiblePicture } = fixture(t);
  const owner = 'agent:one';
  controller.connect(owner, 'Reader');
  const capture = await controller.capturePagePicture(tab);
  assert.deepEqual(capture, { image, masked: true });
  assert.deepEqual(screenshot.mock.calls[0].arguments, [
    {
      tabId: 7,
      origin: 'https://fixture.test',
      documentId: 'main',
      signal: undefined,
    },
  ]);
  const receipt = controller.retainPagePicture(owner, { tabId: tab.id, image });
  assert.equal(receipt.filename, 'page-picture.png');
  assert.equal(receipt.bytes, 3);
  const file = await controller.call(owner, 'browser_artifact', { args: { action: 'read', fileId: receipt.fileId } });
  assert.equal(file.image.data, image.data);
  state.allowed = false;
  await assert.rejects(controller.capturePagePicture(tab), /pagePictureUnavailable/);
  state.observe = false;
  await assert.rejects(controller.capturePagePicture(tab), /pagePictureUnavailable/);
  assert.equal(captureVisiblePicture.mock.callCount(), 0, 'normal pages never fall back to unmasked capture');
});

test('protected captures require the browser gesture and cancel on tab change', async (t) => {
  const { controller, state, screenshot, captureVisiblePicture } = fixture(t, protectedTab);
  assert.deepEqual(await controller.capturePagePicture(protectedTab), { image, masked: false, reason: 'scripts' });
  assert.deepEqual(captureVisiblePicture.mock.calls[0].arguments, [tab.windowId]);
  captureVisiblePicture.mock.mockImplementationOnce(async () => {
    throw new Error('Permission denied');
  });
  await assert.rejects(controller.capturePagePicture(protectedTab), /pagePictureUseMenu/);
  state.active = undefined;
  await assert.rejects(controller.capturePagePicture(protectedTab), /activeTabChanged/);
  state.active = tab;
  await assert.rejects(controller.capturePagePicture(protectedTab), /activeTabChanged/);
  state.active = protectedTab;
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(controller.capturePagePicture(protectedTab, abort.signal), { name: 'AbortError' });
  const running = new AbortController();
  captureVisiblePicture.mock.mockImplementationOnce(async () => {
    running.abort();
    return image;
  });
  await assert.rejects(controller.capturePagePicture(protectedTab, running.signal), { name: 'AbortError' });
  assert.equal(screenshot.mock.callCount(), 0);
});

test('file pages are masked with file access and say why when they are not', async (t) => {
  const fileTab = { ...tab, url: 'file:///report.html' };
  const { controller, state, screenshot, captureVisiblePicture } = fixture(t, fileTab);
  state.frames = [{ documentId: 'file', documentLifecycle: 'active', frameId: 0, url: fileTab.url }];
  assert.deepEqual(await controller.capturePagePicture(fileTab), { image, masked: true });
  assert.equal(screenshot.mock.calls[0].arguments[0].documentId, 'file');
  assert.equal(captureVisiblePicture.mock.callCount(), 0);
  state.allowed = false;
  const unmasked = await controller.capturePagePicture(fileTab);
  assert.deepEqual(unmasked, { image, masked: false, reason: 'fileAccess' });
});
