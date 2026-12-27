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

// Aborts while the controller inspects the target, before any input is sent.
function abortOnNextProbe(browser, abort) {
  const probe = browser.runInPage;
  browser.runInPage = (...args) => {
    browser.runInPage = probe;
    abort.abort();
    return probe(...args);
  };
}

test('native keyboard requires an available port, a current main ref, and a live call', async (t) => {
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
  await assert.rejects(
    call('browser_press', { ...args, ref: childRef }),
    /main-page controls/,
    'reject native keys for embedded refs',
  );
  const abort = new AbortController();
  abortOnNextProbe(browser, abort);
  await assert.rejects(call('browser_press', args, abort.signal), { name: 'AbortError' }, 'honor a cancelled key');
  assert.equal(keyboard.mock.callCount(), 0, 'send no cancelled key');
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
      /inside the screenshot region/,
      'enforce every region boundary',
    );
  }
  const latest = await takePicture(env);
  firstExpiry();
  root.documentId = 'another-root';
  await assert.rejects(
    call('browser_pointer', input(latest.screenshotId)),
    /screenshot is stale/,
    'bind the photo to the captured document',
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
  const pointer = t.mock.fn(async ({ start, end, checkMotion, check, verifyPicture, cancelSignal }) => {
    assert.equal(cancelSignal.aborted, false, 'pass the caller signal for dispatch receipts');
    await check();
    await start();
    await end?.();
    await verifyPicture({ session: {}, captureImage: (run) => run() });
    await checkMotion?.();
    return { dispatched: true };
  });
  const env = await controllerFixture(t, { nativeInput: { pointer }, capture });
  const { browser, call } = env;
  nativePage(browser);
  await call('browser_snapshot');
  const { screenshotId } = await takePicture(env, { ref });
  const abort = new AbortController();
  const drag = await call(
    'browser_pointer',
    { screenshotId, gesture: 'drag', point, end: { x: 30, y: 40 } },
    abort.signal,
  );
  assert.equal(drag.dispatched, true, 'allow matching captured bounds');
  assert.deepEqual(captureSessions, [false, true], 'the first capture is followed by one session recheck');
  assert.ok(
    verificationSignals.every((aborted) => !aborted),
    'verification uses the live document signal',
  );

  const next = await takePicture(env, { ref });
  region = { ...bounds, x: 1 };
  await assert.rejects(
    call('browser_pointer', { screenshotId: next.screenshotId, gesture: 'click', point }),
    /visible screenshot changed/,
    'reject an element image with identical data but moved bounds',
  );
  assert.equal(pointer.mock.calls[0].arguments[0].cancelSignal, abort.signal, 'keep caller cancellation distinct');
});

test('picture verification checks cancellation, expiry and picture replacement', async (t) => {
  let duringVerification = () => {};
  const capture = {
    async screenshot({ session, signal }) {
      if (session) {
        duringVerification();
        signal.throwIfAborted();
      }
      return masked;
    },
  };
  const pointer = async ({ start, verifyPicture }) => {
    await start();
    await verifyPicture({ session: {}, captureImage: (run) => run() });
    assert.fail('Unexpected dispatch');
  };
  const env = await controllerFixture(t, { capture, nativeInput: { pointer } });
  const { call, browser, controller, state, timers } = env;
  nativePage(browser);
  const clearPicture = () => {
    const [clear] = timers.values();
    clear();
  };
  const changes = [
    [(abort) => abort.abort(new Error('call cancelled')), /call cancelled/],
    [() => (state.now += 120_000), /screenshot is stale/],
    [
      () => {
        state.now += 120_000;
        clearPicture();
      },
      /screenshot is stale/,
    ],
    [
      () => controller.frameChanged({ tabId, frameId: 0, documentId: 'another' }),
      /page or session changed|screenshot is stale/,
    ],
  ];
  for (const [change, expected] of changes) {
    const abort = new AbortController();
    const { screenshotId } = await takePicture(env);
    duringVerification = () => change(abort);
    await assert.rejects(
      call('browser_pointer', { screenshotId, point, gesture: 'hover' }, abort.signal),
      expected,
      'reject before dispatch when the picture is no longer valid',
    );
  }
});

test('a screenshot outlives its timer while a card waits or after a card extended it', async (t) => {
  const capture = { screenshot: async () => masked };
  const env = await controllerFixture(t, { capture, nativeInput: { pointer() {} } });
  const { browser, call, controller, panel, state, timers } = env;
  nativePage(browser);
  const page = browser.runInPage;
  browser.runInPage = async (tab, documentId, input) => {
    if (input.kind === 'act' && !input.approved) throw new Error('approval-needed:["Pay",""]');
    return input.kind === 'act' ? { dispatched: true } : page(tab, documentId, input);
  };
  await call('browser_snapshot');
  await takePicture(env);
  const fire = () => {
    const [timer, expire] = [...timers].find(([{ delay }]) => delay >= 90_000);
    timers.delete(timer);
    expire();
    return [...timers.keys()].map(({ delay }) => delay).filter((delay) => delay >= 90_000);
  };
  state.now = 30_000;
  assert.deepEqual(fire(), [90_000], 'wait out the time a card added');
  const clicked = assert.rejects(call('browser_click', { ref }), /declined/);
  const [card] = await approvals(panel);
  state.now = 500_000;
  assert.deepEqual(fire(), [120_000], 'keep the screenshot that a waiting card may need');
  controller.finishApproval(card.id, false);
  await clicked;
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
  const pointer = t.mock.fn(async ({ start, modifiers, verifyPicture }) => {
    await start();
    await verifyPicture?.({ session: {}, captureImage: (run) => run() });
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
