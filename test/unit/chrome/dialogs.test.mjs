import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { createDialogTracker } from '../../../src/chrome/dialogs.js';
import { createInteractionDriver } from '../../../src/chrome/interactions.js';
import { createController } from '../../../src/core/controller/index.js';
import { userWasActive } from '../../../src/core/page/user-activation.js';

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

test('dialog watch checks the scope, ignores child targets, and handles one current reply', async (t) => {
  const { tracker, calls, open, close, detach } = fixture();
  t.after(() => tracker.stop(tabId));
  assert.equal(tracker.opening(tabId), undefined);
  assert.deepEqual(tracker.status(tabId), { watching: false, dialog: null, untrustedPageContent: true });
  let checked = 0;
  const watching = await tracker.watch({ ...scope, check: async () => { checked++; } });
  assert.equal(checked, 2);
  assert.deepEqual(watching, { watching: true });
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

test('dialog watch keeps secret prompts manual, answers other frames and releases on failure or cancellation', async (t) => {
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
  open({ url: 'https://another.test/', message: 'From an embedded page' });
  const embedded = tracker.observed(tabId);
  assert.equal(embedded.type, 'confirm');
  assert.equal(embedded.manual, false);
  assert.equal(embedded.message, 'From an embedded page');
  assert.deepEqual(await tracker.respond(tabId, embedded.id, { accept: true }), { dispatched: true, type: 'confirm', accepted: true });
});

test('concurrent watch scope checks preserve the first reservation', async (t) => {
  const { tracker, calls, open } = fixture();
  t.after(() => tracker.stop(tabId));
  const allowFirst = Promise.withResolvers();
  const allowSecond = Promise.withResolvers();
  const first = tracker.watch({ ...scope, check: () => allowFirst.promise });
  const second = tracker.watch({ ...scope, check: () => allowSecond.promise });
  allowFirst.resolve();
  allowSecond.resolve();
  assert.deepEqual(await first, { watching: true });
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
    ['x'.repeat(70_000), 'x'.repeat(64_000)],
  ]) {
    open({ message });
    assert.equal(tracker.observed(tabId).message, expected);
    close();
  }
});

test('the dialog watch does not expire', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { tracker, calls } = fixture();
  t.after(() => tracker.stop(tabId));
  await tracker.watch(scope);
  // A day is far past any time limit a watch could reasonably carry.
  t.mock.timers.tick(86_400_000);
  assert.equal(tracker.status(tabId).watching, true);
  assert.deepEqual(calls.filter(([operation]) => operation === 'detach'), []);
});

test('dialog watches tolerate incomplete events and preserve a replacement during a pending response', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let sequence = 0;
  const { tracker, state, open, emit } = fixture({ newId: () => String(++sequence) });
  t.after(() => tracker.stop(tabId));
  await tracker.watch({ ...scope, signal: new AbortController().signal });
  emit({ tabId }, 'Page.javascriptDialogOpening');
  assert.equal(tracker.observed(tabId).type, '', 'missing metadata is reported as it arrived');
  open({ type: 'alert', message: undefined });
  assert.equal(tracker.observed(tabId).message, '');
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

test('stopping a watch disables its events while an operation keeps the attach alive', async () => {
  const { api, tracker, calls, open } = fixture();
  await tracker.watch(scope);
  const operation = await acquireDebugger(api, { tabId, kind: 'operation' });
  await tracker.stop(tabId);
  assert.equal(tracker.status(tabId).watching, false);
  assert.deepEqual(calls.at(-1), ['command', { tabId }, 'Page.disable', undefined]);
  assert.equal(calls.some(([method]) => method === 'detach'), false);

  await tracker.watch(scope);
  assert.equal(tracker.status(tabId).watching, true);
  await operation.close();
  open();
  assert.equal(tracker.observed(tabId).type, 'confirm');
  await tracker.stop(tabId);
  assert.deepEqual(calls.filter(([method]) => method === 'attach' || method === 'detach'), [
    ['attach', { tabId }], ['detach', { tabId }],
  ]);
});


async function sharedController({ start = true, options } = {}) {
  const env = fixture();
  const { api, tracker } = env;
  const captureReady = Promise.withResolvers();
  const tab = { id: tabId, url: origin + '/' };
  const owner = 'fixture';
  let access = true;
  const controller = createController({
    dialogs: tracker,
    browser: {
      tab: async (id) => ({ ...tab, id }),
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
  }, options);
  const call = (name, args) => controller.call(owner, name, { args: { tabId, ...args } });
  const share = () => controller.share({ tabId, origin, owner, panel: owner });
  controller.connect(owner, 'Fixture');
  if (start) await share();
  return { ...env, controller, call, share, captureReady, revoke: () => { access = false; } };
}

for (const invalidate of ['lost grant', 'release', 'Stop all']) {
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
    await cancelled;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(tracker.status(tabId).watching, false);
    assert.deepEqual(calls.filter(([method]) => method === 'attach' || method === 'detach'), [
      ['attach', { tabId }], ['detach', { tabId }],
    ]);
  });
}

const attached = (calls) => calls.filter(([method]) => method === 'attach').length;

test('sharing returns after the injected grace period even if Page.enable never replies', async (t) => {
  const setTimeout = t.mock.fn((run, delay) => ({ run, delay }));
  const clearTimeout = t.mock.fn();
  const { controller, state, share, tracker } = await sharedController({ start: false, options: { setTimeout, clearTimeout } });
  t.after(() => controller.stop());
  const enabling = Promise.withResolvers();
  state.onCommand = (method) => {
    if (method === 'Page.enable') {
      enabling.resolve();
      return new Promise(() => {});
    }
  };
  let shared = false;
  const sharing = share().then((grant) => {
    shared = true;
    return grant;
  });
  await enabling.promise;
  await nextTurn();
  assert.equal(shared, false, 'sharing is still waiting for the renderer or the grace period');
  const timer = setTimeout.mock.calls[0]?.result;
  assert.equal(timer?.delay, 1000, 'a silent renderer needs a deadline for sharing');
  timer.run();
  assert.equal((await sharing).tab.id, tabId);
  assert.equal(clearTimeout.mock.calls[0].arguments[0], timer);
  assert.equal(tracker.status(tabId).watching, true, 'the observation remains active while Chrome has yet to reply');
});

test('a watch that becomes ready after the share grace period still observes dialogs', async (t) => {
  const setTimeout = t.mock.fn((run) => run);
  const clearTimeout = t.mock.fn();
  const { controller, state, share, tracker, open } = await sharedController({ start: false, options: { setTimeout, clearTimeout } });
  t.after(() => controller.stop());
  const enabling = Promise.withResolvers();
  const enabled = Promise.withResolvers();
  state.onCommand = (method) => {
    if (method === 'Page.enable') {
      enabling.resolve();
      return enabled.promise;
    }
  };
  const sharing = share();
  await enabling.promise;
  setTimeout.mock.calls[0].result();
  await sharing;
  const changes = state.changes;
  enabled.resolve();
  await nextTurn();
  assert.equal(state.changes, changes + 1, 'Chrome completed the original watch in the background');
  open();
  assert.equal(tracker.observed(tabId).message, 'Continue?');
});

test('tab replacement keeps the new share usable when Page.enable never replies', async (t) => {
  const { controller, state, tracker, open } = await sharedController();
  t.after(() => controller.stop());
  const replacement = tabId + 1;
  const enabling = Promise.withResolvers();
  state.onCommand = (method) => {
    if (method === 'Page.enable') {
      enabling.resolve();
      return new Promise(() => {});
    }
  };
  controller.tabClosed(tabId, replacement);
  await enabling.promise;
  const { tabs } = await controller.call('fixture', 'browser_list_tabs');
  assert.deepEqual(tabs, [{ tabId: replacement, url: origin + '/' }]);
  assert.equal(tracker.status(tabId).watching, false);
  open({}, { tabId: replacement });
  assert.equal(tracker.observed(replacement).message, 'Continue?');
});

for (const kind of ['log', 'routes']) {
  test(`the automatic watch returns after ${kind} debugger recovery`, async (t) => {
    const { api, controller, tracker, calls, open } = await sharedController();
    t.after(() => controller.stop());
    const lease = await acquireDebugger(api, { tabId, kind });
    assert.deepEqual(await lease.recover(), ['watch', kind]);
    await nextTurn();
    assert.equal(attached(calls), 2, 'recovery reopened the debugger for the same share');
    open();
    assert.equal(tracker.observed(tabId).message, 'Continue?');
  });
}

test('recovery can restore the watch while its first Page.enable is still pending', async (t) => {
  const { api, controller, state, share, detach, calls, tracker, open } = await sharedController({ start: false });
  t.after(() => controller.stop());
  const enabling = Promise.withResolvers();
  state.onCommand = (method) => {
    if (method === 'Page.enable') {
      state.onCommand = undefined;
      enabling.resolve();
      return new Promise(() => {});
    }
  };
  const detachCommand = api.debugger.detach;
  t.mock.method(api.debugger, 'detach', async (target) => {
    await detachCommand(target);
    detach();
  });
  const sharing = share();
  await enabling.promise;
  const routes = await acquireDebugger(api, { tabId, kind: 'routes' });
  await routes.recover();
  await sharing;
  await nextTurn();
  assert.equal(attached(calls), 2);
  open();
  assert.equal(tracker.observed(tabId).message, 'Continue?');
});

for (const end of ['stop', 'release']) {
  test(`debugger recovery honors ${end} while detach is in flight`, async (t) => {
    const { api, controller, tracker, calls, call } = await sharedController();
    t.after(() => controller.stop());
    const detaching = Promise.withResolvers();
    const detached = Promise.withResolvers();
    const detach = api.debugger.detach;
    t.mock.method(api.debugger, 'detach', async (target) => {
      detaching.resolve();
      await detached.promise;
      await detach(target);
    });
    const log = await acquireDebugger(api, { tabId, kind: 'log' });
    const recovery = log.recover();
    await detaching.promise;
    if (end === 'stop') await call('browser_dialog', { action: 'stop' });
    else controller.release(tabId);
    detached.resolve();
    await recovery;
    await nextTurn();
    assert.equal(attached(calls), 1);
    assert.equal(tracker.status(tabId).watching, false);
  });
}

test('an external debugger detach leaves the automatic watcher stopped', async (t) => {
  const { controller, tracker, calls, detach } = await sharedController();
  t.after(() => controller.stop());
  detach();
  await nextTurn();
  assert.equal(attached(calls), 1);
  assert.equal(tracker.status(tabId).watching, false);
});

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
  const next = share();
  await nextTurn();
  assert.equal(attached(calls), 1, 'do not open a new debugger session during old-grant teardown');
  detached.resolve();
  await next;
  await nextTurn();
  assert.equal((await call('browser_dialog', { action: 'status' })).watching, true);
  assert.equal(attached(calls), 2);
});

test('the automatic dialog watch outlasts page loads and ends with the tab share', async () => {
  const { controller, tracker, call } = await sharedController();
  assert.equal((await call('browser_dialog', { action: 'status' })).watching, true);
  controller.tabChanged(tabId, { status: 'loading' });
  controller.frameChanged({ tabId, frameId: 0, documentId: 'b' });
  assert.equal(tracker.status(tabId).watching, true);
  controller.release(tabId);
  await nextTurn();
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

async function inputController(t, { watch = true } = {}) {
  const env = fixture();
  const { api, tracker } = env;
  t.after(() => tracker.stop(tabId));
  const probes = [];
  const browser = inputPage(probes);
  const owner = 'sidebar';
  const controller = createController({
    dialogs: watch === null ? undefined : tracker,
    nativeInput: createInteractionDriver(api),
    browser,
    capture: {
      async screenshot({ pictureId }) {
        return {
          width: 100, height: 100, viewport: { width: 100, height: 100 },
          mimeType: 'image/jpeg', data: 'fixture', pointerReady: Boolean(pictureId),
        };
      },
    },
  });
  const call = (name, args) => controller.call(owner, name, { args: { tabId, ...args } });
  controller.connect(owner, 'Fixture');
  await controller.share({ tabId, origin, owner, panel: owner });
  if (watch === false) await call('browser_dialog', { action: 'stop' });
  const { frames } = await call('browser_snapshot');
  const [ref, childRef] = frames.map((frame) => frame.elements[0].ref);
  return { ...env, browser, controller, call, ref, childRef, probes, owner };
}

async function screenshotClick(env) {
  const { screenshotId } = await env.call('browser_screenshot');
  const { x, y } = inputPoint;
  return { screenshotId, gesture: 'click', point: { x, y } };
}

// Opens the dialog while the target is being read, before any input is dispatched.
function openDuringInspection(env) {
  const { runInPage } = env.browser;
  env.browser.runInPage = async (tab, documentId, operation) => {
    const result = await runInPage(tab, documentId, operation);
    if (['inspect', 'pointer-inspect', 'picture-point'].includes(operation.kind)) {
      env.browser.runInPage = runInPage;
      env.open();
    }
    return result;
  };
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

for (const input of Object.keys(inputActions)) {
  test(`${input} rejects a dialog opened between inspection and dispatch`, { timeout: 3_000 }, async (t) => {
    const env = await inputController(t);
    const watchers = trackOpening(t, env.tracker);
    openDuringInspection(env);
    await assert.rejects(inputActions[input](env), dialogGuard);
    assert.equal(watchers.active.size, 0, 'refused input leaves no action dialog listener');
    assert.equal(watchers.closed.length, 0, 'do not register an input listener after a dialog opens');
    assert.deepEqual(inputCommands(env.calls), []);
    assert.ok(!env.probes.includes('act'));
    await assertOnlyWatchRemains(env);
  });
}

test('a dialog opened while a screenshot point is checked stops the input', { timeout: 3_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = await inputController(t);
  const watchers = trackOpening(t, env.tracker);
  const args = await screenshotClick(env);
  openDuringInspection(env);
  const rejected = assert.rejects(env.call('browser_pointer', args), {
    message: 'A JavaScript dialog opened before any pointer input was sent. Handle it before continuing.',
  });
  await nextTurn();
  t.mock.timers.tick(200);
  await rejected;
  assert.equal(watchers.active.size, 0, 'remove the listener after the dialog stops the input');
  assert.equal(watchers.closed.length, 1, 'close the registered input listener');
  assert.deepEqual(inputCommands(env.calls), []);
  await assertOnlyWatchRemains(env);
});

for (const watch of [true, false, null]) {
  test(`screenshot pointer does not capture again before input (watch: ${watch})`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const env = await inputController(t, { watch });
    const watchers = trackOpening(t, env.tracker);
    const input = await screenshotClick(env);
    const captures = () => env.calls.filter(([, , method]) => method === 'Page.captureScreenshot').length;
    const before = captures();
    const result = env.call('browser_pointer', input);
    await nextTurn();
    t.mock.timers.tick(200);
    assert.equal((await result).dispatched, true);
    assert.equal(captures(), before);
    assert.equal(watchers.active.size, 0, 'close every registered listener at completion');
    assert.equal(watchers.closed.length, watch ? 1 : 0, 'close the dispatch listener');
  });
}

for (const [input, eventType] of [['keyboard', 'keyDown'], ['pointer', 'mousePressed']]) {
  test(`native ${input} returns a queued dialog and keeps the real watch attached`, { timeout: 3_000 }, async (t) => {
    const env = await inputController(t);
    const reply = Promise.withResolvers();
    t.after(() => reply.resolve());
    env.state.onCommand = (_method, params) => {
      if (params?.type === eventType) {
        env.open();
        return reply.promise;
      }
    };
    const { dispatched, requiresDialog, observed } = await inputActions[input](env);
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

test('a running watch outlives its RPC and stops even if Page.disable fails', async () => {
  const { tracker, calls, state } = fixture();
  const call = new AbortController();
  await tracker.watch({ ...scope, signal: call.signal });
  call.abort();
  assert.equal(tracker.status(tabId).watching, true);
  state.onCommand = (method) => {
    if (method === 'Page.disable') throw new Error('Page closed');
  };
  await tracker.stop(tabId);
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

const leaving = () => ({ ...scope, documentId: 'doc', pageSignal: new AbortController().signal });

test('leaving a page watches for its prompt only when the page was used', async (t) => {
  const { tracker, state } = fixture();
  t.after(() => tracker.stop(tabId));
  let injection;
  state.used = (request) => { injection = request; return false; };
  await tracker.watchLeaving(leaving());
  assert.deepEqual(injection, { target: { tabId, documentIds: ['doc'] }, func: userWasActive });
  assert.equal(tracker.status(tabId).watching, false);
  state.used = () => true;
  await tracker.watchLeaving(leaving());
  assert.equal(tracker.status(tabId).watching, true);
});

test('a page that never answers does not hold up leaving it', { timeout: 3_000 }, async () => {
  const timers = [];
  const cleared = [];
  const { tracker, state, calls } = fixture({
    setTimeout: (run, milliseconds) => timers.push({ run, milliseconds }),
    clearTimeout: (timer) => cleared.push(timer),
  });
  state.used = () => new Promise(() => {});
  const left = tracker.watchLeaving(leaving());
  assert.equal(timers[0].milliseconds, 1000);
  timers[0].run();
  await assert.rejects(left, { message: 'The page did not answer before it was left.' });
  assert.deepEqual(cleared, [1]);
  assert.deepEqual(calls, []);
});
