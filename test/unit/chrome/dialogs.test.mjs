import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createDialogTracker } from '../../../src/chrome/dialogs.js';
import { createInteractionDriver } from '../../../src/chrome/interactions.js';
import { createController } from '../../../src/core/controller/index.js';

const origin = 'https://fixture.test';
const tabId = 7;
const scope = { tabId, origin, check: async () => {} };

function fixture(options) {
  const calls = [];
  const state = { enabled: true, changes: 0 };
  let onEvent;
  let onDetach;
  const api = {
    scripting: { executeScript: async (injection) => [{ result: await state.used?.(injection) }] },
    debugger: {
      onEvent: { addListener(fn) { onEvent = fn; } },
      onDetach: { addListener(fn) { onDetach = fn; }, removeListener(fn) { if (onDetach === fn) onDetach = undefined; } },
      async attach(target) { calls.push(['attach', target]); await state.attachWait; },
      async detach(target) { calls.push(['detach', target]); },
      async sendCommand(target, method, params) {
        calls.push(['command', target, method, params]);
        if (method === 'Page.enable' && !state.enabled) throw new Error('Fixture cannot enable dialog events');
        return state.onCommand?.(method, params);
      },
    },
  };
  const tracker = createDialogTracker(api, { onChange: () => { state.changes++; }, ...options });
  return {
    api, tracker, state, calls,
    emit: (...args) => onEvent(...args),
    open(params = {}, source = { tabId }) {
      onEvent(source, 'Page.javascriptDialogOpening', { type: 'confirm', url: origin + '/', message: 'Continue?', ...params });
    },
    close: () => onEvent({ tabId }, 'Page.javascriptDialogClosed'),
    detach: () => onDetach({ tabId }),
  };
}

test('dialog watch checks the scope, ignores child targets, and handles one current approved reply', async (t) => {
  const { tracker, calls, open, close, detach } = fixture();
  t.after(() => tracker.stop(tabId));
  assert.equal(tracker.opening(tabId), undefined);
  assert.deepEqual(tracker.status(tabId), { watching: false, dialog: null, untrustedPageContent: true });
  let checked = 0;
  const watching = await tracker.watch({ ...scope, check: async () => { checked++; } });
  assert.equal(checked, 2);
  assert.equal(watching.watching, true);
  assert.ok(watching.expiresInMs > 0);
  assert.deepEqual(await tracker.watch({ ...scope, check: async () => assert.fail('Duplicate attach') }), { watching: true });
  open({}, { tabId: tabId + 1 });
  open({}, { tabId, sessionId: 'child' });
  assert.equal(tracker.observed(tabId), undefined);
  const waiting = tracker.opening(tabId);
  const message = ' Continue?\n 5555 5555 5555 4444\n sk-abcdefghijklmno ';
  open({ message });
  const dialog = await waiting.result;
  assert.equal(dialog.type, 'confirm');
  assert.equal(dialog.manual, false);
  assert.match(dialog.message, /Continue\? \[masked\]\[masked\]/);
  waiting.close();
  await assert.rejects(tracker.respond(tabId, 'stale', { accept: true }), /changed/);
  await assert.rejects(tracker.respond(tabId, dialog.id, { accept: true, input: 'extra text' }), /only applies/);
  assert.deepEqual(await tracker.respond(tabId, dialog.id, { accept: false }), { dispatched: true, type: 'confirm', accepted: false });
  assert.deepEqual(calls.at(-1), ['command', { tabId }, 'Page.handleJavaScriptDialog', { accept: false }]);
  assert.equal(tracker.observed(tabId), undefined);
  open({ type: 'prompt', message: 'Name' });
  const prompt = tracker.observed(tabId);
  assert.deepEqual(await tracker.respond(tabId, prompt.id, { accept: true, input: 'Fixture' }), { dispatched: true, type: 'prompt', accepted: true });
  assert.deepEqual(calls.at(-1), ['command', { tabId }, 'Page.handleJavaScriptDialog', { accept: true, promptText: 'Fixture' }]);
  open({ type: 'alert' });
  close();
  assert.equal(tracker.observed(tabId), undefined);
  detach();
  assert.equal(tracker.status(tabId).watching, false);
});

test('dialog watch treats sensitive prompts and origin changes as manual and releases on failure or cancellation', async (t) => {
  const { tracker, calls, state, open } = fixture();
  t.after(() => tracker.stop(tabId));
  state.enabled = false;
  await assert.rejects(tracker.watch(scope), /cannot enable/);
  assert.equal(tracker.status(tabId).watching, false);
  assert.deepEqual(calls.at(-1), ['detach', { tabId }]);
  state.enabled = true;
  let release;
  state.attachWait = new Promise((resolve) => { release = resolve; });
  const starting = tracker.watch(scope);
  await scope.check();
  await tracker.stop(tabId);
  release();
  await assert.rejects(starting, /watch was cancelled/);
  assert.equal(tracker.status(tabId).watching, false);
  await tracker.watch(scope);
  open({ type: 'prompt', message: 'Enter your password' });
  const sensitive = tracker.observed(tabId);
  assert.equal(sensitive.type, 'prompt');
  assert.equal(sensitive.manual, true);
  assert.equal(sensitive.message, 'Handle this dialog directly in Chrome.');
  await assert.rejects(tracker.respond(tabId, sensitive.id, { accept: true }), /directly in Chrome/);
  open({ url: 'https://another.test/' });
  assert.equal(tracker.observed(tabId).type, 'unshared');
  assert.equal(tracker.observed(tabId).manual, true);
});

test('concurrent watch scope checks preserve the first reservation and its origin', async (t) => {
  const { tracker, calls, open } = fixture();
  t.after(() => tracker.stop(tabId));
  const allowFirst = Promise.withResolvers();
  const allowSecond = Promise.withResolvers();
  const first = tracker.watch({ ...scope, check: () => allowFirst.promise });
  const second = tracker.watch({ ...scope, origin: 'https://another.test', check: () => allowSecond.promise });
  allowFirst.resolve();
  allowSecond.resolve();
  assert.ok((await first).expiresInMs > 0);
  assert.deepEqual(await second, { watching: true });
  assert.equal(calls.filter(([method]) => method === 'attach').length, 1);
  open();
  assert.equal(tracker.observed(tabId).type, 'confirm');
});

test('an idle dialog tracker needs no default options and ignores stray events', () => {
  const { api, open, emit, detach, calls } = fixture();
  const idle = createDialogTracker(api);
  open();
  emit({ tabId }, 'Page.javascriptDialogClosed');
  detach();
  assert.equal(idle.observed(tabId), undefined);
  assert.equal(idle.opening(tabId), undefined);
  assert.deepEqual(idle.status(tabId), { watching: false, dialog: null, untrustedPageContent: true });
  assert.equal(idle.stop(tabId), undefined);
  assert.deepEqual(calls, []);
});

test('dialog masking preserves benign text and masks cards, keys and Bearer credentials', async (t) => {
  const { tracker, open, close } = fixture();
  t.after(() => tracker.stop(tabId));
  await tracker.watch(scope);
  for (const [message, expected] of [
    [' Line one\n  line two ', ' Line one line two '],
    ['Card 5555-5555-5555-4444', 'Card [masked]'],
    ['Key sk-abc12_abcd-999', 'Key [masked]'],
    ['Authorization: Bearer abcd.efgh-ijkl_mnop', 'Authorization: [masked]'],
    ['Use Bearer short', 'Use Bearer short'],
  ]) {
    open({ message });
    assert.equal(tracker.observed(tabId).message, expected);
    close();
  }
});

test('the dialog watch expires exactly 90,000 milliseconds after enabling', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { tracker, calls } = fixture();
  assert.deepEqual(await tracker.watch(scope), { watching: true, expiresInMs: 90_000 });
  t.mock.timers.tick(89_999);
  assert.equal(tracker.status(tabId).watching, true);
  t.mock.timers.tick(1);
  assert.deepEqual(tracker.status(tabId), { watching: false, dialog: null, untrustedPageContent: true });
  await nextTurn();
  assert.deepEqual(calls.filter(([operation]) => operation === 'detach'), [['detach', { tabId }]]);
});

test('dialog watches tolerate incomplete events and preserve a replacement during a pending response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sequence = 0;
  const { tracker, state, open, emit } = fixture({ newId: () => String(++sequence) });
  t.after(() => tracker.stop(tabId));
  await tracker.watch({ ...scope, signal: new AbortController().signal });
  emit({ tabId }, 'Page.javascriptDialogOpening');
  assert.equal(tracker.observed(tabId).type, 'unshared', 'missing prompt metadata stays manual');
  open({ type: 'unsupported', message: undefined });
  assert.equal(tracker.observed(tabId).manual, true, 'an unknown same-origin dialog stays manual');
  await assert.rejects(tracker.respond(tabId, 'stale'), /observed dialog changed/, 'omitted options are accepted');

  open({ type: 'confirm', message: 'A token is required' });
  const current = tracker.observed(tabId);
  assert.equal(current.manual, false, 'a sensitive non-prompt still permits a yes or no response');
  assert.equal(current.message, 'Handle this dialog directly in Chrome.', 'the sensitive message remains private');
  const waiting = Promise.withResolvers();
  state.onCommand = () => waiting.promise;
  const response = tracker.respond(tabId, current.id, { accept: true });
  open({ type: 'alert', message: 'A new alert' });
  const replacement = tracker.observed(tabId);
  waiting.resolve();
  assert.deepEqual(
    await response,
    { dispatched: true, type: 'confirm', accepted: true },
    'the receipt describes the dialog actually dispatched',
  );
  assert.equal(tracker.observed(tabId), replacement, 'the old reply leaves the newly opened dialog in place');
});

test('expiring a watch disables its events while an operation keeps the attach alive', async () => {
  const timeouts = [];
  const { api, tracker, calls, open } = fixture({
    setTimeout: (callback) => timeouts.push(callback),
    clearTimeout() {},
  });
  await tracker.watch(scope);
  const operation = await acquireDebugger(api, { tabId, kind: 'operation' });
  timeouts[0]();
  assert.equal(tracker.status(tabId).watching, false);
  // Wait for expiry cleanup to release the watch slot before starting its replacement.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), ['command', { tabId }, 'Page.disable', undefined]);
  assert.equal(calls.some(([method]) => method === 'detach'), false);

  await tracker.watch(scope);
  timeouts[0]();
  assert.equal(tracker.status(tabId).watching, true);
  await operation.close();
  open();
  assert.equal(tracker.observed(tabId).type, 'confirm');
  await tracker.stop(tabId);
  assert.deepEqual(calls.filter(([method]) => method === 'attach' || method === 'detach'), [
    ['attach', { tabId }], ['detach', { tabId }],
  ]);
});

test('an open dialog keeps its watch past the usual expiry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { tracker, open, close } = fixture();
  await tracker.watch(scope);
  open();
  t.mock.timers.tick(90_000);
  assert.equal(tracker.observed(tabId).type, 'confirm', 'the dialog can still be answered');
  close();
  t.mock.timers.tick(90_000);
  assert.equal(tracker.status(tabId).watching, false);
});

const leavingScope = () => ({ ...scope, documentId: 'main', pageSignal: new AbortController().signal });
const attached = (calls) => calls.filter(([method]) => method === 'attach').length;

test('leaving a page attaches the debugger only after the page was used', async (t) => {
  const { tracker, state, calls, open } = fixture();
  t.after(() => tracker.stop(tabId));
  const injections = [];
  state.used = (injection) => {
    injections.push(injection.target);
    return injections.length > 1;
  };
  await tracker.watchLeaving(leavingScope());
  assert.equal(attached(calls), 0);
  assert.equal(tracker.opening(tabId), undefined);

  await tracker.watchLeaving(leavingScope());
  assert.deepEqual(injections[1], { tabId, documentIds: ['main'] });
  const opening = tracker.opening(tabId);
  open({ type: 'beforeunload', message: '' });
  assert.equal((await opening.result).type, 'beforeunload');
  assert.equal(tracker.observed(tabId).manual, false);
  await tracker.stop(tabId);
  await opening.ended;
});

test('a frozen page is left without a watch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { tracker, state, calls } = fixture();
  const answer = Promise.withResolvers();
  state.used = () => answer.promise;
  const leaving = assert.rejects(tracker.watchLeaving(leavingScope()), /did not answer before it was left/);
  t.mock.timers.tick(1000);
  await leaving;
  answer.resolve(true);
  await nextTurn();
  assert.equal(attached(calls), 0, 'a late answer does not attach the debugger');
  assert.equal(tracker.status(tabId).watching, false);
});

async function sharedController() {
  const { api, tracker, calls } = fixture();
  const captureReady = Promise.withResolvers();
  const tab = { id: tabId, url: origin + '/' };
  const owner = 'fixture';
  let access = true;
  const controller = createController({
    dialogs: tracker,
    browser: {
      tab: async () => tab,
      hasAccess: async () => access,
      frames: async () => [{ frameId: 0, documentLifecycle: 'active', documentId: 'a', url: tab.url }],
    },
    capture: {
      async screenshot({ signal }) {
        const lease = await acquireDebugger(api, { tabId, signal, kind: 'operation' });
        captureReady.resolve();
        try {
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        } finally {
          await lease.close();
        }
      },
    },
  });
  const call = (name, args) => controller.call(owner, name, { args: { tabId, ...args } });
  const share = () => controller.share({ tabId, origin, owner, panel: owner });
  controller.connect(owner, 'Fixture');
  await share();
  return { api, controller, tracker, calls, call, share, captureReady, revoke: () => { access = false; } };
}

for (const invalidate of ['lost grant', 'release', 'Stop all', 'committed navigation']) {
  test(`${invalidate} closes both leases and clears the dialog watch`, async () => {
    const { controller, tracker, calls, call, captureReady, revoke } = await sharedController();
    await call('browser_dialog', { action: 'watch' });
    const capture = call('browser_screenshot');
    await captureReady.promise;
    const cancelled = assert.rejects(capture, /tab was released|page or session changed/);
    if (invalidate === 'lost grant') {
      revoke();
      await assert.rejects(call('browser_dialog', { action: 'status' }), /access was revoked/);
    }
    if (invalidate === 'release') await call('browser_release_tab');
    if (invalidate === 'Stop all') controller.stop();
    if (invalidate === 'committed navigation') controller.frameChanged({ tabId, frameId: 0, documentId: 'b' });
    await cancelled;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(tracker.status(tabId).watching, false);
    assert.deepEqual(calls.filter(([method]) => method === 'attach' || method === 'detach'), [
      ['attach', { tabId }], ['detach', { tabId }],
    ]);
  });
}

test('a replacement dialog watch waits for the old grant to detach', async (t) => {
  const { api, controller, tracker, calls, call, share } = await sharedController();
  t.after(() => controller.stop());
  const detaching = Promise.withResolvers();
  const detached = Promise.withResolvers();
  const detach = api.debugger.detach;
  t.mock.method(api.debugger, 'detach', async (target) => {
    detaching.resolve();
    await detached.promise;
    await detach(target);
  });
  const callSignal = new AbortController();
  await controller.call('fixture', 'browser_dialog', {
    args: { tabId, action: 'watch' },
    signal: callSignal.signal,
  });
  assert.deepEqual(await call('browser_dialog', { action: 'watch' }), { tabId, watching: true });
  callSignal.abort();
  assert.equal(tracker.status(tabId).watching, true, 'successful startup detaches from the call');
  controller.release(tabId);
  await detaching.promise;
  await share();
  const next = call('browser_dialog', { action: 'watch' });
  await nextTurn();
  assert.equal(attached(calls), 1, 'do not open a new debugger session during old-grant teardown');
  detached.resolve();
  assert.equal((await next).watching, true);
  assert.equal(attached(calls), 2);
});

test('a load that has only started keeps the dialog watch until the page is replaced', async () => {
  const { controller, tracker, call } = await sharedController();
  await call('browser_dialog', { action: 'watch' });
  controller.tabChanged(tabId, { status: 'loading' });
  assert.equal(tracker.status(tabId).watching, true);
  controller.frameChanged({ tabId, frameId: 0, documentId: 'b' });
  assert.equal(tracker.status(tabId).watching, false);
});

const inputPoint = { x: 12, y: 30, role: 'button', label: 'Open dialog' };
const inputTarget = { role: inputPoint.role, label: inputPoint.label, signature: 'same' };
const inputTab = { id: tabId, url: origin + '/' };
const dialogGuard = { message: 'Handle the Chrome dialog before using other tools in this tab.' };

function inputPage(probes) {
  return {
    tab: async () => inputTab,
    hasAccess: async () => true,
    frames: async () => [
      { frameId: 0, documentId: 'main', documentLifecycle: 'active', url: inputTab.url },
      { frameId: 1, parentFrameId: 0, parentDocumentId: 'main', documentId: 'child', documentLifecycle: 'active', url: 'https://frame.test/' },
    ],
    async runInPage(_id, _documentId, { kind, snapshotId }) {
      probes.push(kind);
      if (kind === 'snapshot') return { title: 'Fixture', elements: [{ ...inputTarget, ref: snapshotId + ':1' }] };
      if (kind === 'inspect' || kind === 'pointer-inspect') return inputTarget;
      if (kind === 'pointer-point' || kind === 'picture-point') return inputPoint;
      if (kind === 'key-focus' || kind === 'key-verify') return;
      assert.fail(`Unexpected page operation: ${kind}`);
    },
  };
}

async function inputController(t, { afterRecheck = false, recheck, watch = true } = {}) {
  const env = fixture();
  const { api, tracker, open } = env;
  t.after(() => tracker.stop(tabId));
  const probes = [];
  const browser = inputPage(probes);
  let rechecks = 0;
  const owner = 'sidebar';
  const controller = createController({
    dialogs: watch === null ? undefined : tracker,
    nativeInput: createInteractionDriver(api),
    browser,
    capture: {
      async screenshot({ pictureId, session }) {
        if (session) {
          assert.equal(tracker.observed(tabId), undefined, 'an open dialog can block the image recheck');
          rechecks++;
          await recheck?.(rechecks);
          if (rechecks === 2 && afterRecheck) {
            const { frames } = browser;
            browser.frames = (...args) => {
              browser.frames = frames;
              open();
              return frames(...args);
            };
          }
        }
        return {
          width: 100, height: 100, viewport: { width: 100, height: 100 },
          mimeType: 'image/jpeg', data: 'fixture', pointerReady: Boolean(pictureId),
        };
      },
    },
  }, { reviewActions: true });
  const call = (name, args) => controller.call(owner, name, { args: { tabId, ...args } });
  controller.connect(owner, 'Fixture');
  await controller.share({ tabId, origin, owner, panel: owner });
  if (watch) await call('browser_dialog', { action: 'watch' });
  const { frames } = await call('browser_snapshot');
  const [ref, childRef] = frames.map((frame) => frame.elements[0].ref);
  return { ...env, controller, call, ref, childRef, probes, owner };
}

async function approveInput({ controller, owner }, whilePending = () => {}, { tick, allow = true } = {}) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [review] = controller.stateFor(owner, inputTab).approvals;
    if (review) {
      whilePending();
      controller.finishApproval(review.id, allow);
      return;
    }
    if (tick) {
      await nextTurn();
      tick();
    } else {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  assert.fail('The action did not request approval.');
}

async function screenshotClick(env, timers) {
  const screenshot = env.call('browser_screenshot');
  await approveInput(env, undefined, timers);
  const { screenshotId } = await screenshot;
  const { x, y } = inputPoint;
  return { screenshotId, gesture: 'click', point: { x, y } };
}

const inputActions = {
  keyboard: ({ call, ref }) => call('browser_press', { ref, key: 'Enter', native: true }),
  pointer: ({ call, ref }) => call('browser_click', { ref, gesture: 'click' }),
  'DOM click': ({ call, ref }) => call('browser_click', { ref }),
  'embedded DOM click': ({ call, childRef }) => call('browser_click', { ref: childRef }),
};

function inputCommands(calls) {
  return calls.filter(([, , method]) => method?.startsWith('Input.'));
}

async function assertOnlyWatchRemains({ api, calls, tracker }) {
  const status = tracker.status(tabId);
  assert.equal(status.watching, true);
  assert.equal(status.dialog.type, 'confirm');
  assert.equal(status.dialog.message, 'Continue?');
  const next = await acquireDebugger(api, { tabId, kind: 'operation' });
  await next.close();
  assert.deepEqual(calls.filter(([method]) => method === 'attach' || method === 'detach'), [['attach', { tabId }]]);
}

function trackOpening(t, tracker) {
  const { opening } = tracker;
  const active = new Set();
  const closed = [];
  t.mock.method(tracker, 'opening', (id) => {
    const watcher = opening(id);
    if (!watcher) return;
    active.add(watcher);
    return {
      result: watcher.result,
      close() {
        closed.push(watcher);
        active.delete(watcher);
        watcher.close();
      },
    };
  });
  return { active, closed };
}

for (const input of [...Object.keys(inputActions), 'screenshot pointer']) {
  test(`${input} rejects a dialog opened while approval is pending`, { timeout: 3_000 }, async (t) => {
    const env = await inputController(t);
    const watchers = trackOpening(t, env.tracker);
    const result = input === 'screenshot pointer'
      ? env.call('browser_pointer', await screenshotClick(env))
      : inputActions[input](env);
    const rejected = assert.rejects(result, dialogGuard);
    await approveInput(env, () => {
      assert.equal(watchers.active.size, 0, 'no action dialog listener is active during approval');
      assert.equal(watchers.closed.length, input === 'screenshot pointer' ? 1 : 0,
        'only the screenshot pointer has completed an image recheck');
      env.open();
    });
    await rejected;
    assert.equal(watchers.active.size, 0, 'declined input leaves no action dialog listener');
    assert.equal(watchers.closed.length, input === 'screenshot pointer' ? 1 : 0,
      'do not register a new input listener after a dialog opens during approval');
    assert.deepEqual(inputCommands(env.calls), []);
    assert.ok(!env.probes.includes('act'));
    await assertOnlyWatchRemains(env);
  });
}

test('screenshot pointer checks for dialogs again after rechecking the approved image', { timeout: 3_000 }, async (t) => {
  const env = await inputController(t, { afterRecheck: true });
  const result = env.call('browser_pointer', await screenshotClick(env));
  const rejected = assert.rejects(result, dialogGuard);
  await approveInput(env);
  await rejected;
  assert.deepEqual(inputCommands(env.calls), []);
  await assertOnlyWatchRemains(env);
});

for (const recheckNumber of [1, 2]) {
  test(`a dialog interrupts a stalled screenshot pointer recheck ${recheckNumber}`, { timeout: 3_000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const capturing = Promise.withResolvers();
    const image = Promise.withResolvers();
    t.after(() => image.resolve());
    const env = await inputController(t, {
      recheck(number) {
        if (number !== recheckNumber) return;
        capturing.resolve();
        return image.promise;
      },
    });
    const watchers = trackOpening(t, env.tracker);
    const tick = () => t.mock.timers.tick(200);
    const rejected = assert.rejects(env.call('browser_pointer', await screenshotClick(env, { tick })), {
      message: 'A JavaScript dialog opened before any pointer input was sent. Handle it before continuing.',
    }, 'fail with the native pointer dialog error before the capture resolves');
    await nextTurn();
    tick();
    if (recheckNumber === 2) await approveInput(env, undefined, { tick });
    await capturing.promise;
    assert.equal(watchers.active.size, 1, 'register one dialog listener before waiting for the capture');
    env.open();
    await rejected;
    assert.equal(watchers.active.size, 0, 'remove the listener after the capture race rejects');
    assert.equal(watchers.closed.length, recheckNumber, 'close every registered recheck listener');
    assert.deepEqual(env.controller.stateFor(env.owner, inputTab).approvals, [], 'leave no pending approval');
    assert.deepEqual(inputCommands(env.calls), [], 'send no pointer input while capture is stalled');
    await assertOnlyWatchRemains(env);
  });
}

for (const [watch, allow] of [[true, true], [true, false], [false, true], [null, true]]) {
  test(`screenshot pointer completes its normal approval flow (watch: ${watch}, allow: ${allow})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const rechecks = [];
    const env = await inputController(t, { watch, recheck: (number) => rechecks.push(number) });
    const watchers = trackOpening(t, env.tracker);
    const tick = () => t.mock.timers.tick(200);
    const result = env.call('browser_pointer', await screenshotClick(env, { tick }));
    const receipt = allow ? result : assert.rejects(result, /Pointer action declined or cancelled/, 'preserve a decline');
    await approveInput(env, () => {
      assert.deepEqual(rechecks, [1], 'review follows the first recheck only');
      assert.equal(watchers.active.size, 0, 'the recheck listener closes before the review');
    }, { tick, allow });
    const completed = await receipt;
    assert.equal(completed?.dispatched, allow ? true : undefined, 'dispatch only after approval');
    assert.deepEqual(rechecks, allow ? [1, 2] : [1], 'recheck again only after approval');
    assert.equal(watchers.active.size, 0, 'close every registered listener at completion');
    assert.equal(watchers.closed.length, watch ? (allow ? 3 : 1) : 0, 'close recheck and dispatch listeners');
  });
}

test('a screenshot pointer recheck failure closes the capture listener before returning', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failure = new Error('Screenshot capture failed.');
  const env = await inputController(t, { recheck: async () => { throw failure; } });
  const watchers = trackOpening(t, env.tracker);
  const tick = () => t.mock.timers.tick(200);
  const input = await screenshotClick(env, { tick });
  const rejected = assert.rejects(env.call('browser_pointer', input), failure, 'preserve the capture error');
  await nextTurn();
  tick();
  await rejected;
  assert.equal(watchers.active.size, 0, 'remove the listener when the capture fails');
  assert.equal(watchers.closed.length, 1, 'close the first recheck listener exactly once');
  assert.deepEqual(inputCommands(env.calls), [], 'send no pointer input after capture failure');
});

for (const [input, eventType] of [['keyboard', 'keyDown'], ['pointer', 'mousePressed']]) {
  test(`approved native ${input} returns a queued dialog and keeps the real watch attached`, { timeout: 3_000 }, async (t) => {
    const env = await inputController(t);
    const reply = Promise.withResolvers();
    t.after(() => reply.resolve());
    env.state.onCommand = (_method, params) => {
      if (params?.type === eventType) {
        env.open();
        return reply.promise;
      }
    };
    const result = inputActions[input](env);
    await approveInput(env);
    const { dispatched, requiresDialog, observed } = await result;
    assert.deepEqual({ dispatched, requiresDialog, observed }, {
      dispatched: 'queued', requiresDialog: true,
      observed: `A JavaScript dialog opened during ${input} input. Handle it before continuing.`,
    });
    assert.equal(inputCommands(env.calls).at(-1)[3].type, eventType);
    await assertOnlyWatchRemains(env);
  });
}

test('finishing an older debugger watch keeps the current teardown reachable', async (t) => {
  const { api, tracker, state, detach } = fixture();
  const disabling = Promise.withResolvers();
  const disabled = Promise.withResolvers();
  const detaching = Promise.withResolvers();
  const detached = Promise.withResolvers();
  state.onCommand = (method) => {
    if (method !== 'Page.disable') return;
    state.onCommand = undefined;
    disabling.resolve();
    return disabled.promise;
  };
  t.mock.method(api.debugger, 'detach', () => {
    detaching.resolve();
    return detached.promise;
  });
  await tracker.watch(scope);
  const operation = await acquireDebugger(api, { tabId, kind: 'operation' });
  const older = tracker.stop(tabId);
  await disabling.promise;
  detach();
  await tracker.watch(scope);
  const current = tracker.stop(tabId);
  await detaching.promise;
  disabled.resolve();
  await older;
  assert.equal(tracker.stop(tabId), current);
  detached.resolve();
  await current;
  await operation.close();
});

test('a running watch outlives its RPC and stops with the page grant even if Page.disable fails', async () => {
  const { tracker, calls, state } = fixture();
  const call = new AbortController();
  const page = new AbortController();
  await tracker.watch({ ...scope, signal: call.signal, pageSignal: page.signal });
  call.abort();
  assert.equal(tracker.status(tabId).watching, true);
  state.onCommand = (method) => {
    if (method === 'Page.disable') throw new Error('Page closed');
  };
  page.abort();
  await nextTurn();
  assert.equal(tracker.status(tabId).watching, false);
  assert.deepEqual(calls.at(-1), ['detach', { tabId }]);
});

test('aborting the RPC during watch startup closes the Page reservation', async () => {
  const { tracker, state } = fixture();
  const enabling = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const call = new AbortController();
  state.onCommand = (method) => {
    if (method === 'Page.enable') {
      enabling.resolve();
      return reply.promise;
    }
  };
  const start = tracker.watch({ ...scope, signal: call.signal });
  await enabling.promise;
  call.abort(new Error('Startup cancelled'));
  reply.resolve();
  await assert.rejects(start, /Startup cancelled/);
  assert.equal(tracker.status(tabId).watching, false);
});

test('a page that never answers Page.disable cannot hold up the end of its watch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { tracker, calls, state } = fixture();
  const disabling = Promise.withResolvers();
  await tracker.watch(scope);
  state.onCommand = (method) => {
    if (method !== 'Page.disable') return;
    disabling.resolve();
    return new Promise(() => {});
  };
  const stopped = tracker.stop(tabId);
  await disabling.promise;
  t.mock.timers.tick(500);
  await stopped;
  assert.deepEqual(calls.at(-1), ['detach', { tabId }]);
});
