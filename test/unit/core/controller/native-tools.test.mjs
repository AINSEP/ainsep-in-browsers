import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { approvals, childRef, controllerFixture, ref, origin, tabId } from './fixture.mjs';

const point = { x: 10, y: 15 };
const bounds = { x: 0, y: 0, width: 100, height: 100 };
const id = '00000000-0000-4000-8000-000000000009';
const masked = {
  width: 100,
  height: 100,
  viewport: { width: 100, height: 100 },
  mimeType: 'image/jpeg',
  data: 'masked',
  pointerReady: true,
};

function nativePage(browser) {
  const original = browser.runInPage;
  browser.runInPage = async (id, documentId, input) => {
    if (['inspect', 'pointer-inspect'].includes(input.kind)) {
      return { role: 'button', label: 'Fixture', signature: 'signature', destination: origin + '/fixture' };
    }
    if (['picture-point', 'pointer-point'].includes(input.kind)) return { ...point, role: 'button', label: 'Fixture' };
    if (['key-focus', 'key-verify'].includes(input.kind)) return {};
    return original(id, documentId, input);
  };
}

function takePicture({ call }, input) {
  return call('browser_screenshot', input);
}

test('explicit screenshot masks use current refs grouped by their documents', async (t) => {
  const screenshot = t.mock.fn(async () => masked);
  const env = await controllerFixture(t, { capture: { screenshot } });
  await assert.rejects(takePicture(env, { maskRefs: [ref] }), /Stale or unknown/);
  assert.equal(screenshot.mock.callCount(), 0);
  await env.call('browser_snapshot');
  await takePicture(env, { maskRefs: [] });
  assert.equal(screenshot.mock.calls[0].arguments[0].maskRefs, undefined);
  await takePicture(env, { maskRefs: [ref, childRef, ref] });
  const masks = screenshot.mock.calls[1].arguments[0].maskRefs;
  assert.deepEqual(
    [...masks],
    [
      ['root', new Set([ref])],
      ['child', new Set([childRef])],
    ],
  );
});

// Aborts while the controller inspects the target, before any input is sent.
function abortOnNextProbe(browser, abort) {
  const probe = browser.runInPage;
  browser.runInPage = (...args) => {
    browser.runInPage = probe;
    abort.abort();
    return probe(...args);
  };
}

test('native keyboard requires an available port, a current ref, and a live call', async (t) => {
  const without = await controllerFixture(t);
  const args = { key: 'Enter', ref, native: true };
  await assert.rejects(
    without.call('browser_press', args),
    /Native keys are unavailable/,
    'require native keyboard input',
  );
  await assert.rejects(
    without.call('browser_pointer', { screenshotId: id, gesture: 'click', point }),
    /Screenshot pointer actions are unavailable/,
    'require native pointer input for screenshots',
  );
  const keyboard = t.mock.fn(async () => ({ dispatched: true }));
  const { browser, call } = await controllerFixture(t, { nativeInput: { keyboard } });
  nativePage(browser);
  await assert.rejects(call('browser_press', args), /Stale or unknown/, 'require a snapshot reference');
  await call('browser_snapshot');
  const abort = new AbortController();
  abortOnNextProbe(browser, abort);
  await assert.rejects(call('browser_press', args, abort.signal), { name: 'AbortError' }, 'honor a cancelled key');
  assert.equal(keyboard.mock.callCount(), 0, 'send no cancelled key');
});

test('native keys go to the frame that holds the control', async (t) => {
  const keyboard = t.mock.fn(async ({ check, prepare, verify }) => {
    await check();
    await prepare();
    await verify();
    return { dispatched: true };
  });
  const { browser, child, call } = await controllerFixture(t, { nativeInput: { keyboard } });
  nativePage(browser);
  await call('browser_snapshot');
  assert.equal((await call('browser_press', { key: 'Tab', ref: childRef, native: true })).action, 'press');
  assert.equal(keyboard.mock.calls[0].arguments[0].frameId, child.frameId);
});

test('a delivered native key is saved for replay, except one the page records as a click', async (t) => {
  const steps = [];
  const keyboard = t.mock.fn(async () => ({ dispatched: true }));
  const options = { onOperation: (step) => steps.push(step) };
  const { browser, call, finishReceipt } = await controllerFixture(t, { nativeInput: { keyboard } }, options);
  nativePage(browser);
  await call('browser_snapshot');
  await call('browser_press', { key: 'Tab', ref, native: true });
  const activation = call('browser_press', { key: 'Space', ref, native: true });
  await finishReceipt();
  await activation;
  assert.equal(keyboard.mock.callCount(), 2);
  assert.deepEqual(
    steps.map(({ action, input }) => [action, input]),
    [['press', { key: 'Tab', native: true }]],
  );
});

test('a native Enter reports the navigation it caused', async (t) => {
  const keyboard = t.mock.fn(async () => ({ dispatched: true }));
  const { controller, browser, call } = await controllerFixture(t, { nativeInput: { keyboard } });
  nativePage(browser);
  await call('browser_snapshot');
  const pending = call('browser_press', { key: 'Enter', ref, native: true });
  await setImmediate();
  controller.frameChanged({ tabId, frameId: 0, documentId: 'next', url: origin + '/sent' });
  const receipt = await pending;
  assert.deepEqual([receipt.action, receipt.navigated, receipt.url], ['press', true, origin + '/sent']);
});

test('a keyboard failure closes the opening listener and keeps the original cancellation signal linked', async (t) => {
  const close = t.mock.fn();
  const opening = { close, result: new Promise(() => {}) };
  const fault = new Error('Keyboard fixture failure');
  const abort = new AbortController();
  const keyboard = t.mock.fn(async ({ opening: watcher, signal, prepare, verify }) => {
    assert.equal(watcher, opening, 'provide the current opening watcher');
    assert.equal(signal.aborted, false, 'start with a live document and call');
    await prepare();
    await verify();
    abort.abort(fault);
    assert.equal(signal.reason, fault, 'propagate the caller abort into the linked signal');
    throw fault;
  });
  const { browser, call } = await controllerFixture(t, {
    nativeInput: { keyboard },
    dialogs: { opening: () => opening, observed: () => undefined },
  });
  nativePage(browser);
  await call('browser_snapshot');
  await assert.rejects(
    call('browser_press', { key: 'Tab', ref, native: true }, abort.signal),
    fault,
    'preserve the driver failure',
  );
  assert.equal(close.mock.callCount(), 1, 'always close the opening listener');
});

test('screenshot pointers reject wrong documents and out-of-bounds edges', async (t) => {
  const nativeInput = { pointer: () => assert.fail('Unexpected pointer dispatch') };
  const capture = { screenshot: async ({ region }) => ({ ...masked, region }) };
  const env = await controllerFixture(t, { nativeInput, capture });
  const { call, root, state } = env;
  const input = (screenshotId, chosen = point) => ({ screenshotId, gesture: 'click', point: chosen });
  const first = await takePicture(env, { region: { ...bounds, x: 2, y: 3 } });
  for (const outside of [
    { x: 1, y: 15 },
    { x: 10, y: 2 },
    { x: 102, y: 15 },
    { x: 10, y: 103 },
  ]) {
    await assert.rejects(
      call('browser_pointer', input(first.screenshotId, outside)),
      /inside the screenshot region/,
      'enforce every region boundary',
    );
  }
  const latest = await takePicture(env);
  root.documentId = 'another-root';
  await assert.rejects(
    call('browser_pointer', input(latest.screenshotId)),
    /screenshot is stale/,
    'bind the photo to the captured document',
  );
  root.documentId = 'root';
  state.now = 3_600_000;
  await assert.rejects(
    call('browser_pointer', input(latest.screenshotId, { x: 5000, y: 15 })),
    /inside the screenshot region/,
    'keep the photo however old it is',
  );
});

test('a picture pointer keeps its screenshot for further gestures and probes motion during a drag', async (t) => {
  let captures = 0;
  const capture = {
    async screenshot({ elementRef }) {
      captures++;
      const target = elementRef ? { role: 'button', label: 'Fixture' } : undefined;
      return { ...masked, region: bounds, target, warning: 'Masks cover a column.' };
    },
  };
  const pointer = t.mock.fn(async ({ start, end, checkMotion, check, fromScreenshot }) => {
    assert.equal(fromScreenshot, true);
    await check();
    await start();
    await end?.();
    await checkMotion?.();
    return { dispatched: true };
  });
  const env = await controllerFixture(t, { nativeInput: { pointer }, capture });
  const { browser, call } = env;
  nativePage(browser);
  await call('browser_snapshot');
  const { screenshotId, warning } = await takePicture(env, { ref });
  assert.equal(warning, 'Masks cover a column.', 'the screenshot passes on what the page reported');
  const abort = new AbortController();
  const drag = await call(
    'browser_pointer',
    { screenshotId, gesture: 'drag', point, end: { x: 30, y: 40 } },
    abort.signal,
  );
  assert.equal(drag.dispatched, true);
  const again = await call('browser_pointer', { screenshotId, gesture: 'click', point });
  assert.equal(again.dispatched, true, 'the same screenshot serves another gesture');
  assert.equal(captures, 1, 'a gesture takes no second picture');
  assert.equal(pointer.mock.calls[0].arguments[0].cancelSignal, abort.signal, 'keep caller cancellation distinct');
});

test('a screenshot point is clicked once its payment card is accepted, however late', async (t) => {
  const capture = { screenshot: async () => masked };
  const pointer = async ({ start }) => {
    await start();
    return { dispatched: true };
  };
  const env = await controllerFixture(t, { capture, nativeInput: { pointer } });
  const { browser, call, controller, panel, state } = env;
  nativePage(browser);
  const page = browser.runInPage;
  browser.runInPage = async (tab, documentId, input) => {
    if (input.kind === 'picture-point' && !input.approved) throw new Error('approval-needed:["Pay",""]');
    return page(tab, documentId, input);
  };
  const { screenshotId } = await takePicture(env);
  const clicked = call('browser_pointer', { screenshotId, point, gesture: 'click' });
  const [card] = await approvals(panel);
  state.now = 3_600_000;
  controller.finishApproval(card.id, true);
  assert.equal((await clicked).dispatched, true);
});

test('only a picture gesture that presses something is checked for deleting', async (t) => {
  const capture = { screenshot: async () => masked };
  const pointer = async ({ start }) => {
    await start();
    return { dispatched: true };
  };
  const env = await controllerFixture(t, { capture, nativeInput: { pointer } });
  const { browser, call } = env;
  nativePage(browser);
  const page = browser.runInPage;
  const checked = [];
  browser.runInPage = async (tab, documentId, input) => {
    if (input.kind === 'picture-point') checked.push(input.passive);
    return page(tab, documentId, input);
  };
  const { screenshotId } = await takePicture(env);
  await call('browser_pointer', { screenshotId, point, gesture: 'hover' });
  const hovered = checked.splice(0);
  await call('browser_pointer', { screenshotId, point, gesture: 'click' });
  assert.ok(hovered.length > 0 && hovered.every((passive) => passive === true));
  assert.ok(checked.length > 0 && checked.every((passive) => passive === undefined));
});

test('a screenshot omits the pointer ID without pointer readiness and is withheld after cancellation', async (t) => {
  let duringCapture = () => {};
  const capture = {
    async screenshot() {
      duringCapture();
      return { ...masked, pointerReady: false };
    },
  };
  const env = await controllerFixture(t, { capture, nativeInput: { pointer() {} } });
  const { call } = env;
  const image = await takePicture(env);
  assert.deepEqual(image.image, { mimeType: 'image/jpeg', data: 'masked' }, 'return the captured pixels');
  assert.equal(image.screenshotId, undefined, 'omit a pointer ID if capture could not bind coordinates');
  const abort = new AbortController();
  duringCapture = () => abort.abort();
  await assert.rejects(call('browser_screenshot', {}, abort.signal), { name: 'AbortError' });
});

test('a native click gesture watches page-started downloads for the target', async (t) => {
  const pointer = t.mock.fn(async ({ start }) => {
    await start();
    return { dispatched: true };
  });
  const finish = t.mock.fn(async () => ({ download: { uncertain: true, downloadIds: [3, 4] } }));
  const stop = t.mock.fn();
  const watchStartedDownload = t.mock.fn(() => ({ finish, stop }));
  const { browser, call, finishReceipt } = await controllerFixture(t, {
    nativeInput: { pointer },
    files: { watchStartedDownload },
  });
  nativePage(browser);
  await call('browser_snapshot');
  const pending = call('browser_click', { ref, gesture: 'click' });
  await finishReceipt();
  assert.deepEqual(
    (await pending).download,
    { uncertain: true, downloadIds: [3, 4] },
    'merge the download receipt into the native click receipt',
  );
  const [scope] = watchStartedDownload.mock.calls[0].arguments;
  assert.deepEqual(
    { destination: scope.destination, origin: scope.origin },
    { destination: origin + '/fixture', origin },
    'watch the site and pointer destination',
  );
  assert.equal(stop.mock.callCount(), 1, 'stop the watch after the receipt');
});

test('a held click uses the native pointer with its duration', async (t) => {
  const pointer = t.mock.fn(async ({ start }) => {
    await start();
    return { dispatched: true };
  });
  const { browser, call, finishReceipt } = await controllerFixture(t, { nativeInput: { pointer } });
  nativePage(browser);
  await call('browser_snapshot');
  const pending = call('browser_click', { ref, holdMs: 2000 });
  await finishReceipt();
  assert.equal((await pending).dispatched, true);
  const [{ gesture, holdMs, end }] = pointer.mock.calls[0].arguments;
  assert.deepEqual([gesture, holdMs, end], ['click', 2000, undefined]);
});

test('element pointers reject a stale reference and send nothing once cancelled', async (t) => {
  const pointer = t.mock.fn(async ({ start, dialogOpening }) => {
    assert.equal(dialogOpening, undefined, 'omit the opening watcher without a dialog port');
    await start();
    return { dispatched: true };
  });
  const { browser, call } = await controllerFixture(t, { nativeInput: { pointer } });
  nativePage(browser);
  await assert.rejects(call('browser_hover', { ref }), /Stale or unknown/, 'require a current pointer target');
  await call('browser_snapshot');
  assert.equal((await call('browser_hover', { ref })).dispatched, true, 'dispatch a current pointer target');
  for (const [name, args] of [
    ['browser_hover', { ref }],
    ['browser_drag', { ref, targetRef: ref }],
  ]) {
    const abort = new AbortController();
    abortOnNextProbe(browser, abort);
    await assert.rejects(call(name, args, abort.signal), { name: 'AbortError' });
  }
  assert.equal(pointer.mock.callCount(), 1, 'make no input call for a cancelled pointer');
});

test('dialog actions require a manageable observed dialog and pass the chosen answer', async (t) => {
  const response = t.mock.fn(async () => ({ accepted: false }));
  let dialog = { id, type: 'beforeunload', message: 'Continue?', manual: true };
  const dialogs = { observed: () => dialog, respond: response };
  const { call } = await controllerFixture(t, { dialogs });
  await assert.rejects(
    call('browser_dialog', { action: 'dismiss' }),
    /Handle this dialog directly/,
    'reject a dialog reserved for manual handling',
  );
  dialog = { ...dialog, manual: false };
  const dismissed = await call('browser_dialog', { action: 'dismiss' });
  assert.deepEqual(dismissed, { tabId, accepted: false }, 'preserve the dismissal receipt');
  assert.deepEqual(
    response.mock.calls[0].arguments,
    [tabId, id, { accept: false, input: undefined }],
    'pass the answer to the exact dialog ID',
  );
});

test('annotated screenshots retain an unchanged pointer picture and apply click modifiers', async (t) => {
  const pixels = { geometry: { x: 0, y: 0, width: 100, height: 100 }, masks: [] };
  const screenshot = async () => ({ ...masked, pixels });
  const compareView = t.mock.fn(async () => ({ image: { ...masked, data: 'outlined' }, changes: { compared: true } }));
  const pointer = t.mock.fn(async ({ start, modifiers }) => {
    await start();
    assert.deepEqual(modifiers, ['ctrl']);
    return { dispatched: true };
  });
  const { browser, call, finishReceipt } = await controllerFixture(t, {
    capture: { screenshot, compareView },
    nativeInput: { pointer },
  });
  nativePage(browser);
  await call('browser_screenshot');
  const latest = await call('browser_screenshot', { changes: true });
  assert.equal(latest.image.data, 'outlined');
  assert.equal(latest.changes.compared, true);
  assert.equal(compareView.mock.calls[0].arguments[0].previous, pixels);
  const action = call('browser_pointer', {
    screenshotId: latest.screenshotId,
    point,
    gesture: 'click',
    modifiers: ['ctrl'],
  });
  await finishReceipt();
  assert.equal((await action).dispatched, true);
  await call('browser_snapshot');
  const click = call('browser_click', { ref, modifiers: ['ctrl'] });
  await finishReceipt();
  assert.equal((await click).dispatched, true);
  assert.equal(pointer.mock.callCount(), 2);
});
