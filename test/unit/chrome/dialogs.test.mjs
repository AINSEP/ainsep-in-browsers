import assert from 'node:assert/strict';
import test from 'node:test';
import { createDialogTracker } from '../../../src/chrome/dialogs.js';

const origin = 'https://fixture.test';
const tabId = 7;
const scope = { tabId, origin, check: async () => {} };

function fixture() {
  const calls = [];
  const state = { enabled: true, changes: 0 };
  let onEvent;
  let onDetach;
  const api = {
    debugger: {
      onEvent: { addListener(fn) { onEvent = fn; } },
      onDetach: { addListener(fn) { onDetach = fn; } },
      async attach(target) { calls.push(['attach', target]); await state.attachWait; },
      async detach(target) { calls.push(['detach', target]); },
      async sendCommand(target, method, params) {
        calls.push(['command', target, method, params]);
        if (method === 'Page.enable' && !state.enabled) throw new Error('Fixture cannot enable dialog events');
      },
    },
  };
  const tracker = createDialogTracker(api, { onChange: () => { state.changes++; } });
  return {
    tracker, state, calls,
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
  await assert.rejects(tracker.respond(tabId, 'stale', true), /changed/);
  await assert.rejects(tracker.respond(tabId, dialog.id, true, 'extra text'), /only applies/);
  assert.deepEqual(await tracker.respond(tabId, dialog.id, false), { dispatched: true, type: 'confirm', accepted: false });
  assert.deepEqual(calls.at(-1), ['command', { tabId }, 'Page.handleJavaScriptDialog', { accept: false }]);
  assert.equal(tracker.observed(tabId), undefined);
  open({ type: 'prompt', message: 'Name' });
  const prompt = tracker.observed(tabId);
  assert.deepEqual(await tracker.respond(tabId, prompt.id, true, 'Fixture'), { dispatched: true, type: 'prompt', accepted: true });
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
  await assert.rejects(tracker.respond(tabId, sensitive.id, true), /directly in Chrome/);
  open({ url: 'https://another.test/' });
  assert.equal(tracker.observed(tabId).type, 'unshared');
  assert.equal(tracker.observed(tabId).manual, true);
});
