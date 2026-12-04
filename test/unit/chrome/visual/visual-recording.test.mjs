import assert from 'node:assert/strict';
import test from 'node:test';
import { createVisualRecording } from '../../../../src/chrome/visual/visual-recording.js';

const tabId = 7;
const panel = 'fixture-panel';
const origin = 'https://fixture.test';
const configuration = { tabId, panel, windowId: 2 };

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const state = { active: tabId, status: 'complete', documentId: 'first', grant: 'current' };
  const events = [];
  const badges = [];
  const recorder = createVisualRecording({
    browser: {
      async activeTab(windowId) { assert.equal(windowId, 2); return { id: state.active }; },
      async tab(id) { assert.equal(id, tabId); return { status: state.status }; },
    },
    capture: {
      async open({ tabId, documentId }) {
        events.push({ type: 'capture-open', tabId, documentId });
        return {
          async frame(currentDocument, readPointer) {
            state.duringFrame?.();
            const pointer = await readPointer?.();
            if (state.failure) throw state.failure;
            await state.wait?.promise;
            return { data: currentDocument, pointer };
          },
          async close() { events.push({ type: 'capture-close' }); },
        };
      },
    },
    async observePointer(tabId, documentId, { kind }) {
        events.push({ type: 'pointer', kind, tabId, documentId });
        return { position: { x: 0.5, y: 0.5, ageMs: 0 } };
    },
    controller: { async visualScope() {
      return { grant: state.grant, origin, documentId: state.documentId, check: async () => {} };
    } },
    ui: {
      async setBadgeColor(_tabId, color) { assert.equal(color, '#b83434'); },
      async setBadge(_tabId, text) { badges.push(text); },
    },
  }, { onChange() {} });
  return { recorder, state, events, badges };
}

test('recording requires the active tab, limits concurrent work, and tears down the exact owner', async (t) => {
  const { recorder, state, events, badges } = fixture();
  t.after(() => recorder.stopAll());
  state.active = 8;
  await assert.rejects(recorder.start(configuration), /Activate the shared tab/);
  assert.equal(recorder.active(), false);
  await assert.rejects(recorder.frame(panel, 'missing'), /recording ended/, 'a missing session cannot return a frame');
  state.active = tabId;
  const { id } = await recorder.start(configuration);
  assert.equal(recorder.active(), true);
  await assert.rejects(recorder.start(configuration), /Finish the current clip/);
  await assert.rejects(recorder.frame(panel, 'stale'), /recording ended/);
  await assert.rejects(recorder.frame('other', id), /recording ended/, 'only the recording panel may read a frame');
  await recorder.stopTab(tabId + 1);
  await recorder.stopPanel('other');
  await recorder.stopOwned(panel, 'stale');
  assert.equal(recorder.active(), true);
  state.wait = deferred();
  const frame = recorder.frame(panel, id);
  await assert.rejects(recorder.frame(panel, id), /still processing/);
  state.wait.resolve();
  assert.deepEqual(await frame, { data: 'first', pointer: undefined });
  await recorder.navigation(tabId + 1);
  assert.equal(recorder.active(), true);
  await recorder.navigation(tabId);
  assert.equal(recorder.active(), false);
  assert.deepEqual(events, [{ type: 'capture-open', tabId, documentId: 'first' }, { type: 'capture-close' }]);
  assert.deepEqual(badges, ['REC', '']);
});

test('navigation-following clips resume only after the original grant and new document are verified', async (t) => {
  const { recorder, state, events, badges } = fixture();
  t.after(() => recorder.stopAll());
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const { id } = await recorder.start({ ...configuration, followNavigation: true, pointerOverlay: true });
  assert.equal((await recorder.frame(panel, id)).data, 'first');
  recorder.navigation(tabId);
  state.status = 'loading';
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true });
  state.status = 'complete';
  state.documentId = 'second';
  state.grant = 'replacement';
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true });
  state.grant = 'current';
  const frame = await recorder.frame(panel, id);
  assert.equal(frame.data, 'second');
  assert.deepEqual(frame.pointer.position, { x: 0.5, y: 0.5, ageMs: 0 });
  assert.deepEqual(badges, ['REC', 'REC']);
  assert.deepEqual(events.filter(({ kind }) => kind).map(({ kind, documentId }) => [kind, documentId]), [
    ['start', 'first'], ['read', 'first'], ['start', 'second'], ['read', 'second'],
  ]);
  recorder.navigation(tabId);
  now += 8_001;
  await assert.rejects(recorder.frame(panel, id), /did not load in time/);
  assert.deepEqual(events.slice(-2), [{ type: 'pointer', kind: 'stop', tabId, documentId: 'second' }, { type: 'capture-close' }]);
  assert.equal(recorder.active(), false);
});

test('a moving capture is skipped while a different capture failure ends the recording', async (t) => {
  const { recorder, state, badges } = fixture();
  t.after(() => recorder.stopAll());
  const { id } = await recorder.start(configuration);
  state.failure = Object.assign(new Error('Fixture moved'), { name: 'CaptureGeometryChanged' });
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true });
  assert.equal(recorder.active(), true);
  state.failure = new Error('Fixture capture disappeared');
  await assert.rejects(recorder.frame(panel, id), /capture disappeared/);
  assert.equal(recorder.active(), false);
  assert.deepEqual(badges, ['REC', '']);
});

test('navigation during capture skips old frames and transient errors before resuming', async (t) => {
  const { recorder, state, events } = fixture();
  t.after(() => recorder.stopAll());
  const { id } = await recorder.start({ ...configuration, followNavigation: true });
  state.duringFrame = () => recorder.navigation(tabId);
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true }, 'do not show a frame from the old document');

  state.documentId = 'second';
  state.duringFrame = () => {
    recorder.navigation(tabId);
    throw new Error('Fixture document was just replaced');
  };
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true }, 'retry a capture failure during navigation');
  assert.equal(recorder.active(), true, 'keep the existing capture session during a retry');
  state.documentId = 'third';
  state.duringFrame = undefined;
  assert.equal((await recorder.frame(panel, id)).data, 'third', 'resume capture on the verified document');
  assert.equal(events.filter(({ type }) => type === 'capture-open').length, 1, 'reuse the original debugger transport');
  const stopping = recorder.stopAll();
  await assert.rejects(recorder.frame(panel, id), /recording ended/, 'reject frames once a stop has aborted the session');
  await stopping;
});
