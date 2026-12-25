import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { childRef, controllerFixture, ref, origin, tabId } from './fixture.mjs';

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

async function takePicture({ call, approve }, input) {
  const picture = call('browser_screenshot', input);
  await approve();
  return picture;
}

test('native keyboard requires an available port, a current main ref, and user approval', async (t) => {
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
  const { browser, call, approve } = await controllerFixture(t, { nativeInput: { keyboard } });
  nativePage(browser);
  await assert.rejects(call('browser_press', args), /Stale or unknown/, 'require a snapshot reference');
  await call('browser_snapshot');
  await assert.rejects(
    call('browser_press', { ...args, ref: childRef }),
    /main-page controls/,
    'reject native keys for embedded refs',
  );
  const denied = assert.rejects(call('browser_press', args), /Key press declined or cancelled/, 'honor a declined key');
  const review = await approve(false);
  assert.equal(
    review.description,
    'Press Enter on button “Fixture” using native keyboard input',
    'describe a key without Shift',
  );
  await denied;
  assert.equal(keyboard.mock.callCount(), 0, 'send no unapproved key');
});

test('a native Enter reports the navigation it caused', async (t) => {
  const keyboard = t.mock.fn(async () => ({ dispatched: true }));
  const { controller, browser, call, approve } = await controllerFixture(t, { nativeInput: { keyboard } });
  nativePage(browser);
  await call('browser_snapshot');
  const pending = call('browser_press', { key: 'Enter', ref, native: true });
  await approve();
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
  const { browser, call, approve } = await controllerFixture(t, {
    nativeInput: { keyboard },
    dialogs: { opening: () => opening, observed: () => undefined },
  });
  nativePage(browser);
  await call('browser_snapshot');
  const rejected = assert.rejects(
    call('browser_press', { key: 'Tab', ref, native: true }, abort.signal),
    fault,
    'preserve the driver failure',
  );
  await approve();
  await rejected;
  assert.equal(close.mock.callCount(), 1, 'always close the opening listener');
});

test('screenshot pointers reject wrong documents, stale timers and out-of-bounds edges', async (t) => {
  const nativeInput = { pointer: () => assert.fail('Unexpected pointer dispatch') };
  const capture = { screenshot: async ({ region }) => ({ ...masked, region }) };
  const env = await controllerFixture(t, { nativeInput, capture });
  const { call, root, state, timers } = env;
  const input = (screenshotId, chosen = point) => ({ screenshotId, gesture: 'click', point: chosen });
  const first = await takePicture(env, { region: { ...bounds, x: 2, y: 3 } });
  const [[, firstExpiry]] = timers;
  for (const outside of [
    { x: 1, y: 15 },
    { x: 10, y: 2 },
    { x: 102, y: 15 },
    { x: 10, y: 103 },
  ]) {
    await assert.rejects(
      call('browser_pointer', input(first.screenshotId, outside)),
      /inside the approved screenshot/,
      'enforce every region boundary',
    );
  }
  const latest = await takePicture(env);
  firstExpiry();
  root.documentId = 'another-root';
  await assert.rejects(
    call('browser_pointer', input(latest.screenshotId)),
    /screenshot is stale/,
    'bind the approved photo to the captured document',
  );
  root.documentId = 'root';
  state.now = 120_000;
  await assert.rejects(
    call('browser_pointer', input(latest.screenshotId)),
    /screenshot is stale/,
    'check expiry even before the timer runs',
  );
  const [[timer, expire]] = timers;
  expire();
  assert.equal(timers.has(timer), false, 'clear the timer for the active picture');
  await assert.rejects(
    call('browser_pointer', input(latest.screenshotId)),
    /screenshot is stale/,
    'forget the expired picture',
  );
});

test('picture pointer rechecks element bounds and uses its motion probe during a drag', async (t) => {
  let region = bounds;
  const captureSessions = [];
  const verificationSignals = [];
  const capture = {
    async screenshot({ elementRef, session, signal }) {
      captureSessions.push(Boolean(session));
      if (session) verificationSignals.push(signal.aborted);
      const target = elementRef ? { role: 'button', label: 'Fixture' } : undefined;
      return { ...masked, region, target };
    },
  };
  const pointer = t.mock.fn(async ({ start, end, checkMotion, check, approve, cancelSignal }) => {
    assert.equal(cancelSignal.aborted, false, 'pass the caller signal for dispatch receipts');
    await check();
    const session = {};
    await approve({ start: await start(), end: end && (await end()), session, captureImage: (run) => run() });
    await checkMotion?.();
    return { dispatched: true };
  });
  const env = await controllerFixture(t, { nativeInput: { pointer }, capture });
  const { browser, call, approve } = env;
  nativePage(browser);
  await call('browser_snapshot');
  const { screenshotId } = await takePicture(env, { ref });
  const abort = new AbortController();
  const drag = call('browser_pointer', { screenshotId, gesture: 'drag', point, end: { x: 30, y: 40 } }, abort.signal);
  const review = await approve();
  assert.deepEqual(
    review.points,
    [
      { x: 0.1, y: 0.15 },
      { x: 0.3, y: 0.4 },
    ],
    'mark both approved points',
  );
  assert.equal((await drag).dispatched, true, 'allow matching captured bounds');
  assert.deepEqual(captureSessions, [false, true, true], 'the preview capture is followed by two session rechecks');
  assert.ok(
    verificationSignals.every((aborted) => !aborted),
    'verification uses the live document signal',
  );

  const next = await takePicture(env, { ref });
  const failed = assert.rejects(
    call('browser_pointer', { screenshotId: next.screenshotId, gesture: 'click', point }),
    /visible screenshot changed/,
    'reject an element image with identical data but moved bounds',
  );
  await setImmediate();
  region = { ...bounds, x: 1 };
  await approve();
  await failed;
  assert.equal(pointer.mock.calls[0].arguments[0].cancelSignal, abort.signal, 'keep caller cancellation distinct');
});

test('picture approval checks cancellation, expiry and picture replacement after the decision', async (t) => {
  const capture = { screenshot: async () => masked };
  const pointer = async ({ start, approve }) => {
    await approve({ start: await start(), session: {}, captureImage: (run) => run() });
    assert.fail('Unexpected dispatch');
  };
  const env = await controllerFixture(t, { capture, nativeInput: { pointer } });
  const { call, browser, controller, panel, state, timers } = env;
  nativePage(browser);
  for (const outcome of ['abort', 'expires', 'cleared']) {
    const abort = new AbortController();
    const { screenshotId } = await takePicture(env);
    const expected = outcome === 'abort' ? /call cancelled/ : /screenshot is stale/;
    const failed = assert.rejects(
      call('browser_pointer', { screenshotId, point, gesture: 'hover' }, abort.signal),
      expected,
      'reject before rechecking when the approved action is no longer valid',
    );
    await setImmediate();
    const [review] = panel().approvals;
    controller.finishApproval(review.id, true);
    if (outcome === 'abort') abort.abort(new Error('call cancelled'));
    if (outcome === 'expires') state.now += 120_000;
    if (outcome === 'cleared') {
      const [clear] = timers.values();
      clear();
    }
    await failed;
  }
  const { screenshotId } = await takePicture(env);
  const invalidated = assert.rejects(
    call('browser_pointer', { screenshotId, point, gesture: 'hover' }),
    /page or session changed|screenshot is stale/,
    'reject an invalidated picture during approval',
  );
  await setImmediate();
  const [review] = panel().approvals;
  controller.finishApproval(review.id, true);
  controller.frameChanged({ tabId, frameId: 0, documentId: 'another' });
  await invalidated;
});

test('screenshot sharing rechecks an allowed review against late cancellation and pointer readiness', async (t) => {
  const capture = { screenshot: async () => ({ ...masked, pointerReady: false }) };
  const env = await controllerFixture(t, { capture, nativeInput: { pointer() {} } });
  const { call, controller, panel } = env;
  const image = await takePicture(env);
  assert.deepEqual(image.image, { mimeType: 'image/jpeg', data: 'masked' }, 'return the approved pixels');
  assert.equal(image.screenshotId, undefined, 'omit a pointer ID if capture could not bind coordinates');
  const abort = new AbortController();
  const pending = assert.rejects(
    call('browser_screenshot', {}, abort.signal),
    /sharing was declined or cancelled/,
    'reject promptly when the caller cancels immediately after approval',
  );
  await setImmediate();
  const [review] = panel().approvals;
  controller.finishApproval(review.id, true);
  abort.abort();
  await pending;
});

test('a native click gesture watches page-started downloads for the approved target', async (t) => {
  const pointer = t.mock.fn(async ({ start }) => {
    await start();
    return { dispatched: true };
  });
  const finish = t.mock.fn(async () => ({ download: { uncertain: true, downloadIds: [3, 4] } }));
  const stop = t.mock.fn();
  const watchStartedDownload = t.mock.fn(() => ({ finish, stop }));
  const { browser, call, approve, finishReceipt } = await controllerFixture(t, {
    nativeInput: { pointer },
    files: { watchStartedDownload },
  });
  nativePage(browser);
  await call('browser_snapshot');
  const pending = call('browser_click', { ref, gesture: 'click' });
  await approve();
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
    'watch the approved site and pointer destination',
  );
  assert.equal(stop.mock.callCount(), 1, 'stop the watch after the receipt');
});

test('a held click uses the native pointer with its duration', async (t) => {
  const pointer = t.mock.fn(async ({ start }) => {
    await start();
    return { dispatched: true };
  });
  const { browser, call, approve, finishReceipt } = await controllerFixture(t, { nativeInput: { pointer } });
  nativePage(browser);
  await call('browser_snapshot');
  const pending = call('browser_click', { ref, holdMs: 2000 });
  assert.equal((await approve()).description, 'Press and hold “Fixture” for 2000 ms');
  await finishReceipt();
  assert.equal((await pending).dispatched, true);
  const [{ gesture, holdMs, end }] = pointer.mock.calls[0].arguments;
  assert.deepEqual([gesture, holdMs, end], ['click', 2000, undefined]);
});

test('element pointer review can decline without pointer dispatch and rejects a stale reference', async (t) => {
  const pointer = t.mock.fn(async ({ start, dialogOpening }) => {
    assert.equal(dialogOpening, undefined, 'omit the opening watcher without a dialog port');
    await start();
    return { dispatched: true };
  });
  const { browser, call, approve } = await controllerFixture(t, { nativeInput: { pointer } });
  nativePage(browser);
  await assert.rejects(call('browser_hover', { ref }), /Stale or unknown/, 'require a current pointer target');
  await call('browser_snapshot');
  const denied = assert.rejects(call('browser_hover', { ref }), /Pointer action declined/, 'honor pointer review');
  assert.equal((await approve(false)).description, 'Hover over “Fixture”', 'name the element in the review');
  await denied;
  assert.equal(pointer.mock.callCount(), 0, 'make no input call for a declined pointer');
  const hover = call('browser_hover', { ref });
  await approve();
  assert.equal((await hover).dispatched, true, 'dispatch an accepted pointer');
  const drag = assert.rejects(call('browser_drag', { ref, targetRef: ref }), /Pointer action declined/);
  assert.equal((await approve(false)).description, 'Drag “Fixture” onto “Fixture”', 'name a site only when it differs');
  await drag;
});

test('dialog actions require a manageable observed dialog and preserve user choice', async (t) => {
  const response = t.mock.fn(async () => ({ accepted: false }));
  let dialog = { id, type: 'beforeunload', message: 'Continue?', manual: true };
  const dialogs = { observed: () => dialog, respond: response };
  const { approve, call } = await controllerFixture(t, { dialogs });
  await assert.rejects(
    call('browser_dialog', { action: 'dismiss' }),
    /Handle this dialog directly/,
    'reject a dialog reserved for manual handling',
  );
  dialog = { ...dialog, manual: false };
  const dismiss = call('browser_dialog', { action: 'dismiss' });
  assert.equal((await approve()).description, 'Dismiss beforeunload “Continue?”', 'describe dismissal without text');
  assert.deepEqual(await dismiss, { tabId, accepted: false }, 'preserve the dismissal receipt');
  assert.deepEqual(
    response.mock.calls[0].arguments,
    [tabId, id, { accept: false, input: undefined }],
    'pass the approved answer to the exact dialog ID',
  );
});

test('annotated screenshots retain an unchanged pointer picture and apply click modifiers', async (t) => {
  const pixels = { geometry: { x: 0, y: 0, width: 100, height: 100 }, masks: [] };
  const screenshot = async () => ({ ...masked, pixels });
  const compareView = t.mock.fn(async () => ({ image: { ...masked, data: 'outlined' }, changes: { compared: true } }));
  const pointer = t.mock.fn(async ({ start, modifiers, approve }) => {
    const target = await start();
    await approve?.({ start: target, session: {}, captureImage: (run) => run() });
    assert.deepEqual(modifiers, ['ctrl']);
    return { dispatched: true };
  });
  const { browser, call, finishReceipt } = await controllerFixture(
    t,
    {
      capture: { screenshot, compareView },
      nativeInput: { pointer },
    },
    { reviewActions: false },
  );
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
