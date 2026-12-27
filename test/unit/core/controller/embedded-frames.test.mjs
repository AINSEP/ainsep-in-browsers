import assert from 'node:assert/strict';
import test from 'node:test';
import { inEmbeddedFrames } from '../../../../src/core/controller/embedded-frames.js';
import { approvals, controllerFixture, origin, otherOrigin, tabId } from './fixture.mjs';

const point = { x: 10, y: 15 };
const local = { x: 2, y: 3 };
const pay = 'approval-needed:["Pay now",""]';
const manual = 'Complete this sensitive action manually.';
const unchecked = 'Click inside an embedded frame that AINSEP could not check for a payment';
const masked = {
  width: 100,
  height: 100,
  viewport: { width: 100, height: 100 },
  mimeType: 'image/jpeg',
  data: 'masked',
  pointerReady: true,
};

const pageError = (message) => Object.assign(new Error(message), { name: 'PageOperationError' });

function payButton(operation) {
  if (!operation.approved) throw pageError(pay);
  return operation.point;
}

async function pointer({ start, end }) {
  const from = await start();
  return { dispatched: true, from, ...(end && { to: await end() }) };
}

async function wheel({ check }) {
  await check();
  return { dispatched: true };
}

async function keys({ verify }) {
  await verify({ key: 'a', printable: true, modifiers: [] });
  return { dispatched: true };
}

// The main page cannot look into its frame, so `inside` answers for the frame's own document.
async function framedPage(t, inside) {
  const insertText = async () => ({ dispatched: true });
  const env = await controllerFixture(t, {
    capture: { screenshot: async () => masked },
    nativeInput: { pointer, wheel, keys, insertText },
  });
  env.browser.frameGeometry = async () => ({ index: 0 });
  env.browser.runInPage = async (_tab, documentId, operation) => {
    env.state.reads.push({ documentId, ...operation });
    if (documentId === env.child.documentId) return inside(operation);
    if (operation.kind === 'focus-sensitive') return { sensitive: false, editable: null, frame: { path: [0] } };
    return { ...operation.point, frame: { path: [0], point: local } };
  };
  return env;
}

const insideReads = ({ state }) => state.reads.filter(({ documentId }) => documentId === 'child');

test('a click on a pay button inside a frame of another site waits for its card', async (t) => {
  const env = await framedPage(t, payButton);
  const clicked = env.call('browser_mouse', { action: 'click', point });
  const [card] = await approvals(env.panel);
  assert.deepEqual([card.description, card.origin], ['Pay now', otherOrigin]);
  env.controller.finishApproval(card.id, true);
  assert.deepEqual((await clicked).from, point, 'the frame details stay out of the input');
  assert.deepEqual(insideReads(env)[0], {
    documentId: 'child',
    kind: 'coordinate-point',
    origin: otherOrigin,
    point: local,
  });
});

test('a screenshot click inside a frame raises the same card, and a hover does not look inside', async (t) => {
  const env = await framedPage(t, payButton);
  const { screenshotId } = await env.call('browser_screenshot');
  await env.call('browser_pointer', { screenshotId, gesture: 'hover', point });
  assert.equal(insideReads(env).length, 0);
  const clicked = env.call('browser_pointer', { screenshotId, gesture: 'click', point });
  const [card] = await approvals(env.panel);
  assert.equal(card.description, 'Pay now');
  env.controller.finishApproval(card.id, false);
  await assert.rejects(clicked, /declined/);
});

test('a secret field inside a frame is refused, while scrolling over the frame stays free', async (t) => {
  const env = await framedPage(t, () => {
    throw pageError(manual);
  });
  await assert.rejects(env.call('browser_mouse', { action: 'click', point }), { message: manual });
  const scrolled = await env.call('browser_mouse', { action: 'scroll', point, direction: 'down' });
  assert.equal(scrolled.dispatched, true);
  assert.equal(insideReads(env).length, 1);
});

test('a frame that cannot be checked leaves one card for the whole action', async (t) => {
  const env = await framedPage(t, () => {
    throw new Error('Cannot access contents of the page.');
  });
  const dragged = env.call('browser_mouse', { action: 'drag', point, end: { x: 20, y: 25 } });
  const [card] = await approvals(env.panel);
  assert.deepEqual([card.description, card.origin], [unchecked, origin]);
  env.controller.finishApproval(card.id, true);
  assert.equal((await dragged).dispatched, true);
});

test('typing and pasting into a secret field of a focused frame are refused', async (t) => {
  const env = await framedPage(t, () => ({ sensitive: true, editable: true }));
  for (const input of [{ text: 'x' }, { keys: 'ctrl+v' }, { keys: 'a' }]) {
    await assert.rejects(env.call('browser_keyboard', input), { message: manual });
  }
});

test('typing goes on in a focused frame that holds no secret or cannot be reached', async (t) => {
  const env = await framedPage(t, () => ({ sensitive: false, editable: false }));
  assert.equal((await env.call('browser_keyboard', { text: 'x' })).dispatched, true);
  env.browser.frameGeometry = async () => {
    throw new Error('The embedded frame moved.');
  };
  assert.equal((await env.call('browser_keyboard', { text: 'x' })).dispatched, true);
});

test('the walk into frames follows nested paths and answers nothing when one cannot be reached', async (t) => {
  const { browser, child, state, root } = await controllerFixture(t);
  const main = { tabId, documentId: root.documentId };
  const nested = {
    ...child,
    frameId: 4,
    parentFrameId: child.frameId,
    parentDocumentId: child.documentId,
    documentId: 'nested',
  };
  // A frame that the browser closes to extensions and a frame that is not shown are both passed over.
  const own = { ...child, frameId: 5, documentId: 'own', url: 'chrome-extension://fixture/page.html' };
  const cached = { ...child, frameId: 6, documentId: 'cached', documentLifecycle: 'cached' };
  state.frames = [root, own, cached, child, nested];
  browser.frameGeometry = async () => ({ index: 0 });
  const operation = () => ({ kind: 'coordinate-point', point: local });
  const walk = (found) => inEmbeddedFrames(browser, main, { found, operation });
  browser.runInPage = async (_tab, documentId) =>
    documentId === 'child' ? { frame: { path: [0] } } : { reached: documentId };
  assert.deepEqual(await walk({ frame: { path: [0] } }), { reached: 'nested' });
  assert.equal(await walk({ frame: { path: null } }), undefined, 'a frame in a shadow root has no path');
  assert.equal(await walk({ frame: { path: [1] } }), undefined, 'no frame is at that index');
  browser.runInPage = async () => ({ frame: { path: [] } });
  assert.equal(await walk({ frame: { path: [0] } }), undefined, 'a page cannot keep the walk going');
  browser.runInPage = async () => {
    throw new DOMException('Stopped.', 'AbortError');
  };
  await assert.rejects(walk({ frame: { path: [0] } }), { name: 'AbortError' });
});
