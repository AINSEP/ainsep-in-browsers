import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createPageSharing } from '../../../src/core/page-sharing.js';

const owner = 'agent:recipient';
const tab = { id: 7, windowId: 2, url: 'https://fixture.test/page' };
const origin = new URL(tab.url).origin;
const main = { frameId: 0, documentId: 'main', documentLifecycle: 'active', url: tab.url };
const child = {
  frameId: 1,
  documentId: 'child',
  parentFrameId: 0,
  parentDocumentId: 'main',
  documentLifecycle: 'active',
  url: `${origin}/child`,
};

function fixture(t) {
  const state = { connected: true, tab, frames: [main, child], results: [], pending: new Map(), ref: 'read:3' };
  const sendPage = t.mock.fn(() => ({ id: 'message' }));
  const shareReference = t.mock.fn(() => state.ref);
  const notify = t.mock.fn();
  const runInPage = t.mock.fn((_id, doc, operation) => {
    if (operation.kind === 'share-pick-stop') return Promise.resolve({ closed: true });
    const gate = Promise.withResolvers();
    state.pending.set(doc, gate);
    return gate.promise;
  });
  const runInFrames = t.mock.fn(async () => state.results);
  const service = createPageSharing(
    {
      browser: {
        activeTab: async () => state.tab,
        frames: async () => state.frames,
        runInPage,
        runInFrames,
      },
      controller: { stateFor: () => ({ agents: state.connected ? [{ id: owner }] : [] }), shareReference },
      agentChat: { sendPage },
      notify,
    },
    { newId: () => 'picker' },
  );
  return { state, service, sendPage, shareReference, runInPage, runInFrames, notify };
}

test('sidebar reads the focused selection, and the menu identifies its exact frame', async (t) => {
  const { state, service, sendPage, shareReference, runInFrames, notify } = fixture(t);
  state.results = [
    { documentId: 'wrong', result: { text: 'Wrong frame' } },
    { documentId: 'main', result: { text: 'Older selection', focused: true, childFocused: true } },
    { documentId: 'child', result: { text: 'Selected text', focused: true } },
  ];
  assert.deepEqual(await service.send({ owner, mode: 'selection', windowId: 2 }), { id: 'message' });
  assert.deepEqual(sendPage.mock.calls[0].arguments, [
    owner,
    {
      kind: 'selection',
      tabId: 7,
      windowId: 2,
      url: child.url,
      frameId: 1,
      text: 'Selected text',
    },
  ]);
  state.results = [
    { documentId: 'child', result: { text: 'Choose', element: { label: 'Choose', role: 'button' }, refs: ['read:3'] } },
  ];
  state.ref = undefined;
  await service.send({ owner, mode: 'context', tab, frameId: 1, href: child.url });
  assert.deepEqual(
    runInFrames.mock.calls[1].arguments[1].map(({ documentId }) => documentId),
    ['child'],
  );
  assert.deepEqual(shareReference.mock.calls[0].arguments, [
    owner,
    { tabId: 7, documentId: 'child', refs: ['read:3'] },
  ]);
  assert.deepEqual(sendPage.mock.calls[1].arguments[1].element, { label: 'Choose', role: 'button' });
  service.notice(2, 'pageSendComplete');
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(service.takeNotice(1), undefined);
  assert.equal(service.takeNotice(2), 'pageSendComplete');
  assert.equal(service.takeNotice(2), undefined);
});

test('an accessible blank frame keeps its ID and text and reports its blank address', async (t) => {
  const { state, service, sendPage } = fixture(t);
  const blank = { ...child, frameId: 2, documentId: 'blank', url: 'about:blank' };
  const inaccessible = { ...child, frameId: 3, documentId: 'opaque', url: 'data:text/html,private' };
  state.frames = [main, child, blank, inaccessible];
  state.results = [
    { documentId: 'main', result: { text: 'Older selection', focused: true, childFocused: true } },
    { documentId: 'blank', result: { text: 'User selection' } },
  ];
  await service.send({ owner, mode: 'selection', windowId: 2 });
  assert.deepEqual(sendPage.mock.calls[0].arguments[1], {
    kind: 'selection',
    frameId: 2,
    url: 'about:blank',
    text: 'User selection',
    tabId: 7,
    windowId: 2,
  });
});

test('a frame with no web page behind it is left out of the send', async (t) => {
  const { state, service, runInFrames } = fixture(t);
  const other = { ...child, frameId: 2, documentId: 'other', url: 'chrome-extension://fixture/frame.html' };
  state.frames = [main, other];
  state.results = [{ documentId: 'main', result: { text: 'Selected text' } }];
  await service.send({ owner, mode: 'selection', windowId: 2 });
  assert.deepEqual(
    runInFrames.mock.calls[0].arguments[1].map(({ documentId }) => documentId),
    ['main'],
  );
});

test('pick stops other documents, sends current refs, and discards changes and cancellation', async (t) => {
  const { state, service, sendPage, runInPage } = fixture(t);
  const send = (signal) => service.send({ owner, mode: 'pick', tab, signal });
  const selection = { text: 'Button', element: { label: 'Button', role: 'button' }, refs: ['read:3'] };
  const first = send();
  await setImmediate();
  state.pending.get('child').resolve(selection);
  assert.deepEqual(await first, { id: 'message' });
  assert.equal(sendPage.mock.calls[0].arguments[1].element.ref, 'read:3');
  assert.deepEqual(
    runInPage.mock.calls.slice(-2).map(({ arguments: [, doc, { kind }] }) => [doc, kind]),
    [
      ['main', 'share-pick-stop'],
      ['child', 'share-pick-stop'],
    ],
  );
  const pending = send();
  await setImmediate();
  const old = state.pending.get('child');
  const next = send();
  assert.equal(await pending, null);
  await setImmediate();
  old.resolve(selection);
  state.pending.get('main').resolve({ cancelled: true });
  assert.equal(await next, null);
  const stale = send();
  await setImmediate();
  state.frames = [main];
  state.pending.get('child').resolve(selection);
  await assert.rejects(stale, /pageSendUnavailable/);
  const stopped = send();
  await setImmediate();
  service.disconnect('agent:other');
  service.disconnect(owner);
  assert.equal(await stopped, null);
  const tabClosed = send();
  await setImmediate();
  service.cancelTab(tab.id);
  assert.equal(await tabClosed, null);
  const all = send();
  await setImmediate();
  service.stop();
  assert.equal(await all, null);
  assert.equal(await send(AbortSignal.abort()), null);
  assert.equal(sendPage.mock.callCount(), 1);
});

test('unavailable pages, no eligible selection, and disconnected agents produce sidebar errors', async (t) => {
  const { state, service, sendPage } = fixture(t);
  const send = (params = {}) => service.send({ owner, mode: 'selection', ...params });
  await assert.rejects(send(), /pageSendNoSelection/);
  await assert.rejects(send({ mode: 'context' }), /pageSendUnavailable/);
  await assert.rejects(send({ frameId: 5 }), /pageSendUnavailable/);
  await assert.rejects(send({ frameId: 1, href: `${origin}/wrong` }), /pageSendUnavailable/);
  state.tab = { ...tab, url: 'chrome://settings/' };
  await assert.rejects(send(), /pageSendUnavailable/);
  state.tab = undefined;
  await assert.rejects(send(), /pageSendUnavailable/);
  state.tab = tab;
  state.frames = [child];
  await assert.rejects(send(), /pageSendUnavailable/);
  state.frames = undefined;
  await assert.rejects(send(), /pageSendUnavailable/);
  state.frames = [main];
  const gone = send({ mode: 'pick' });
  await setImmediate();
  state.pending.get('main').resolve({ closed: true });
  await assert.rejects(gone, /pageSendUnavailable/);
  const disappeared = send({ mode: 'pick' });
  await setImmediate();
  state.frames = undefined;
  state.pending.get('main').resolve({ text: 'Late result' });
  await assert.rejects(disappeared, /pageSendUnavailable/);
  state.connected = false;
  await assert.rejects(send(), /pageSendNoAgent/);
  assert.equal(sendPage.mock.callCount(), 0);
});

test('pictures are addressed to the chosen agent and discard captures interrupted by tab activation', async (t) => {
  const file = { fileId: 'file', mimeType: 'image/png' };
  const capture = t.mock.fn(async () => ({ image: {}, masked: false }));
  const retain = t.mock.fn(() => file);
  const sendPage = t.mock.fn(() => ({ id: 'message' }));
  const service = createPageSharing(
    {
      browser: { activeTab: async () => tab },
      controller: {
        stateFor: () => ({ agents: [{ id: owner }] }),
        capturePagePicture: capture,
        retainPagePicture: retain,
      },
      agentChat: { sendPage },
      notify() {},
    },
    { newId: () => 'picker' },
  );
  const send = (signal) => service.send({ owner, mode: 'picture', windowId: 2, signal });
  assert.deepEqual(await send(), { id: 'message' });
  const [recipient, message] = sendPage.mock.calls[0].arguments;
  assert.equal(recipient, owner);
  assert.equal(message.kind, 'picture');
  assert.equal(message.masked, false);
  assert.equal(message.file, file);
  assert.match(message.text, /image is unmasked/);
  await service.send({ owner, mode: 'picture', tab: { ...tab, url: 'chrome://settings/' } });
  assert.equal(sendPage.mock.calls[1].arguments[1].url, null);
  capture.mock.mockImplementationOnce(async () => ({ image: {}, masked: true }));
  await send(new AbortController().signal);
  assert.equal(sendPage.mock.calls[2].arguments[1].masked, true);
  capture.mock.mockImplementationOnce(async () => ({ image: {}, masked: false, reason: 'fileAccess' }));
  await send();
  assert.match(sendPage.mock.calls[3].arguments[1].text, /not allowed to access file pages, so the image is unmasked/);
  const gate = Promise.withResolvers();
  capture.mock.mockImplementationOnce(() => gate.promise);
  const pending = send();
  await setImmediate();
  service.switchTab({ tabId: tab.id, windowId: tab.windowId });
  service.switchTab({ tabId: 19, windowId: tab.windowId + 1 });
  service.switchTab({ tabId: 19, windowId: tab.windowId });
  gate.resolve({ image: {}, masked: true });
  await assert.rejects(pending, /activeTabChanged/);
  for (const [stop, error] of [
    [() => service.cancelTab(tab.id), /activeTabChanged/],
    [() => service.disconnect(owner), /pageSendNoAgent/],
    [() => service.stop(), /pagePictureUnavailable/],
  ]) {
    const delayed = Promise.withResolvers();
    capture.mock.mockImplementationOnce(() => delayed.promise);
    const pending = send();
    await setImmediate();
    stop();
    delayed.resolve({ image: {}, masked: true });
    await assert.rejects(pending, error);
  }
  assert.equal(retain.mock.callCount(), 4);
});

test('leaving the tab of a waiting picker cancels it, and other windows leave it alone', async (t) => {
  const { service, sendPage, runInPage } = fixture(t);
  const stops = () => runInPage.mock.calls.filter(({ arguments: [, , { kind }] }) => kind === 'share-pick-stop');
  const picking = service.send({ owner, mode: 'pick', tab });
  await setImmediate();
  service.switchTab({ tabId: 99, windowId: tab.windowId + 1 });
  service.switchTab({ tabId: tab.id, windowId: tab.windowId });
  await setImmediate();
  assert.equal(stops().length, 0);
  service.switchTab({ tabId: tab.id + 1, windowId: tab.windowId });
  assert.equal(await picking, null);
  assert.ok(stops().length);
  assert.equal(sendPage.mock.callCount(), 0);
});
