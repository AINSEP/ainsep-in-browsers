import assert from 'node:assert/strict';
import test from 'node:test';
import { createVisualRecording, maxClipDuration } from '../../../../src/chrome/visual/visual-recording.js';

import { createTabFeatures } from '../../../../src/core/controller/tab-features.js';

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
  const grant = new AbortController();
  const features = createTabFeatures(grant.signal);
  const badges = [];
  const recorder = createVisualRecording({
    browser: {
      async activeTab(windowId) { assert.equal(windowId, 2); return { id: state.active }; },
      async tab(id) { assert.equal(id, tabId); return { status: state.status }; },
      async focusTab(id) { assert.equal(id, tabId); return { windowId: 2 }; },
    },
    capture: {
      async open({ tabId, documentId, signal, kind }) {
        assert.equal(kind, 'recording');
        events.push({ type: 'capture-open', tabId, documentId });
        if (state.onCaptureAbort) signal.addEventListener('abort', state.onCaptureAbort, { once: true });
        return {
          async frame(currentDocument, readPointer, currentOrigin) {
            state.frameOrigin = currentOrigin;
            state.duringFrame?.();
            const pointer = await readPointer?.();
            if (state.failure) throw state.failure;
            await state.wait?.promise;
            return { data: currentDocument, pointer };
          },
          async close() {
            events.push({ type: 'capture-close' });
            await state.onCaptureClose?.();
          },
        };
      },
    },
    async observePointer(tabId, documentId, { kind }) {
        events.push({ type: 'pointer', kind, tabId, documentId });
      await state.onPointer?.(kind);
        return { position: { x: 0.5, y: 0.5, ageMs: 0 } };
    },
    controller: { async visualScope() {
      await state.onScope?.();
      return {
        capture: (run) => run(), features, grant: state.grant, grantSignal: grant.signal,
        origin: state.origin ?? origin, documentId: state.documentId, check: async () => {},
      };
    } },
    encode: {
      async start() {},
      async add() {},
      async finish() { return { bytes: 1 }; },
      async export(_id, file) { return file; },
    },
    ui: {
      setBadgeColor(_tabId, color) {
        assert.equal(color, '#b83434', 'the recording badge uses its recording color');
        return state.onBadgeColor?.() ?? Promise.resolve();
      },
      setBadge(_tabId, text) {
        badges.push(text);
        return state.onBadge?.(text) ?? Promise.resolve();
      },
    },
  }, { onChange() {} });
  return { recorder, state, events, badges, grant };
}

test('an idle recorder accepts omitted options and ignores stop requests', () => {
  const recorder = createVisualRecording({});
  assert.equal(recorder.active(), false, 'a new recorder has no active session');
  assert.equal(recorder.stopAll(), undefined, 'an idle recorder has nothing to close');
});

test('recording requires the active tab, limits concurrent work, and tears down the exact owner', async (t) => {
  const { recorder, state, events, badges } = fixture();
  t.after(() => recorder.stopAll());
  state.active = 8;
  await assert.rejects(recorder.start(configuration), /Activate the shared tab/);
  assert.equal(recorder.active(), false);
  await assert.rejects(recorder.frame(panel, 'missing'), /recording ended/, 'a missing session cannot return a frame');
  state.active = tabId;
  const { id } = await recorder.start({ ...configuration, region: { x: 0, y: 0, width: 10, height: 10 } });
  assert.equal(recorder.active(), true);
  await assert.rejects(recorder.start(configuration), /Finish the current clip/);
  await assert.rejects(recorder.frame(panel, 'stale'), /recording ended/);
  await assert.rejects(recorder.frame('other', id), /recording ended/, 'only the recording panel may read a frame');
  await recorder.stopTab(tabId + 1);
  await recorder.stopPanel('other');
  await recorder.stopOwned('other', id);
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
  now += 300_001;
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

test('navigation before recording startup finishes leaves the badge and debugger untouched', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const { recorder, state, badges, events } = fixture();
  const entered = deferred();
  const resume = deferred();
  state.onScope = () => {
    entered.resolve();
    return resume.promise;
  };
  const started = recorder.start({ ...configuration, followNavigation: true });
  const rejected = assert.rejects(started, /tab is navigating/, 'navigation prevents startup on the old document');
  await entered.promise;
  recorder.navigation(tabId);
  resume.resolve();
  await rejected;
  assert.deepEqual(badges, [], 'a failed setup leaves the badge alone');
  assert.deepEqual(events, [], 'a failed setup never opens capture');
  assert.equal(recorder.active(), false, 'the startup reservation is released');
});

test('all recording stop routes close capture exactly once, including clip expiry', async (t) => {
  const timers = t.mock.timers;
  timers.enable({ apis: ['setTimeout'] });
  const { recorder, state, events, badges } = fixture();
  state.onPointer = async (kind) => {
    if (kind === 'stop') throw new Error('The pointer document is gone.');
  };
  state.onBadge = async (text) => {
    if (!text) throw new Error('The badge tab is gone.');
  };

  for (const stop of [
    () => recorder.stopTab(tabId),
    () => recorder.stopPanel(panel),
    (id) => recorder.stopOwned(panel, id),
    () => timers.tick(maxClipDuration),
  ]) {
    const before = events.filter(({ type }) => type === 'capture-close').length;
    const { id } = await recorder.start({ ...configuration, pointerOverlay: true });
    stop(id);
    const closing = recorder.stopAll();
    assert.ok(closing instanceof Promise, 'an active stop exposes the pending cleanup');
    assert.equal(recorder.stopAll(), closing, 'repeated stops reuse the same cleanup promise');
    await closing;
    assert.equal(recorder.active(), false, 'the stop clears the active recording');
    assert.equal(events.filter(({ type }) => type === 'capture-close').length, before + 1, 'capture closes once');
    assert.equal(badges.at(-1), '', 'cleanup attempted to clear the recording badge');
  }
});

test('reentrant stop and grant release share the same recording cleanup', async (t) => {
  const { recorder, state, grant } = fixture();
  t.after(() => recorder.stopAll());
  let nested;
  state.onCaptureAbort = () => {
    nested = recorder.stopAll();
  };
  const close = t.mock.fn();
  state.onCaptureClose = close;
  await recorder.start(configuration);
  grant.abort();
  const stopping = recorder.stopAll();
  assert.equal(nested, stopping);
  await stopping;
  assert.equal(close.mock.callCount(), 1);
  assert.equal(recorder.active(), false);
});

test('an agent stopping after debugger detach receives an interruption note before tab release', async (t) => {
  const { recorder, grant } = fixture();
  t.after(() => grant.abort());
  const owner = 'agent:fixture';
  const { recordingId } = await recorder.call({ owner, input: { action: 'start', tabId, format: 'webm' } });
  // Chrome can detach the debugger before the tab removal event revokes its grant.
  await recorder.stopTab(tabId);
  assert.equal(recorder.active(), false);
  assert.equal(grant.signal.aborted, false);
  assert.deepEqual(await recorder.call({ owner, input: { action: 'stop', recordingId } }), {
    recordingId,
    status: 'stopped',
    note: 'The recording was interrupted because the browser debugger disconnected.',
  });
  assert.deepEqual(await recorder.call({ owner, input: { action: 'export', recordingId } }), { bytes: 1 });
});

test('a debugger detach during a requested stop does not label the clip interrupted', async () => {
  const { recorder, state } = fixture();
  const owner = 'agent:fixture';
  const { recordingId } = await recorder.call({ owner, input: { action: 'start', tabId, format: 'webm' } });
  state.onCaptureClose = () => { recorder.stopTab(tabId); };
  assert.deepEqual(await recorder.call({ owner, input: { action: 'stop', recordingId } }), {
    recordingId,
    status: 'stopped',
  });
});

test('a recording releases partial setup on call cancellation and detaches after success', async (t) => {
  const { recorder, state, badges } = fixture();
  t.after(() => recorder.stopAll());
  const opening = new AbortController();
  state.onBadge = (badge) => {
    if (badge) opening.abort(new Error('Cancelled setup'));
  };
  await assert.rejects(recorder.start({ ...configuration, signal: opening.signal }), /Cancelled setup/);
  assert.deepEqual(badges, ['REC', '']);
  const call = new AbortController();
  const { id } = await recorder.start({ ...configuration, signal: call.signal });
  call.abort();
  assert.equal((await recorder.frame(panel, id)).data, 'first');
  await assert.rejects(recorder.start({ ...configuration, signal: call.signal }), { name: 'AbortError' });
});

test('recording retries when either badge update races navigation, and follows the tab to another site', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const { recorder, state } = fixture();
  t.after(() => recorder.stopAll());
  const { id } = await recorder.start({ ...configuration, followNavigation: true });
  recorder.navigation(tabId);
  state.origin = 'https://other.test';
  state.onBadgeColor = () => recorder.navigation(tabId);
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true }, 'skip if navigation races badge color');
  state.onBadgeColor = undefined;
  state.onBadge = () => recorder.navigation(tabId);
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true }, 'skip if navigation races badge text');
  state.onBadge = undefined;
  state.documentId = 'second';
  assert.equal((await recorder.frame(panel, id)).data, 'second', 'capture resumes once the new scope stays stable');
  assert.equal(state.frameOrigin, 'https://other.test', 'masking uses the site now in the tab');
});

test('a new navigation queued after the badge update skips the frame before capture', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const { recorder, state, events } = fixture();
  t.after(() => recorder.stopAll());
  const { id } = await recorder.start({ ...configuration, followNavigation: true, pointerOverlay: true });
  recorder.navigation(tabId);
  state.documentId = 'second';
  const writing = deferred();
  const ready = deferred();
  state.onBadge = () => {
    writing.resolve();
    return ready.promise;
  };
  const frame = recorder.frame(panel, id);
  await writing.promise;
  ready.resolve();
  queueMicrotask(() => recorder.navigation(tabId));
  assert.deepEqual(await frame, { skipped: true }, 'a newly queued navigation supersedes the verified scope');
  assert.equal(events.length, 2, 'the next document has no pointer or frame activity yet');
  state.onBadge = undefined;
});

test('a stopped recording does not retry an interrupted navigation update', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  const { recorder, state } = fixture();
  const { id } = await recorder.start({ ...configuration, followNavigation: true });
  recorder.navigation(tabId);
  const writing = deferred();
  const ready = deferred();
  state.onBadgeColor = () => {
    writing.resolve();
    return ready.promise;
  };
  const frame = recorder.frame(panel, id);
  const rejected = assert.rejects(frame, { name: 'AbortError' }, 'an explicit stop prevents navigation retries');
  await writing.promise;
  const stopping = recorder.stopAll();
  assert.equal(recorder.active(), true, 'keep the slot reserved until the badge write settles');
  ready.resolve();
  await stopping;
  await rejected;
  assert.equal(recorder.active(), false, 'an interrupted navigation cannot keep a stopped recording alive');
});

test('a persistent scope mismatch explains why navigation could not resume', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { recorder, state } = fixture();
  const { id } = await recorder.start({ ...configuration, followNavigation: true });
  recorder.navigation(tabId);
  state.grant = 'other';
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true });
  t.mock.timers.tick(300_001);
  await assert.rejects(recorder.frame(panel, id), /grant changed/);
  assert.equal(recorder.active(), false);
});

test('transient scope failure during navigation is retried', async (t) => {
  const { recorder, state } = fixture();
  t.after(() => recorder.stopAll());
  const { id } = await recorder.start({ ...configuration, followNavigation: true });
  recorder.navigation(tabId);
  state.onScope = () => { throw new Error('Still loading'); };
  assert.deepEqual(await recorder.frame(panel, id), { skipped: true });
  state.onScope = undefined;
  assert.equal((await recorder.frame(panel, id)).data, 'first');
});

test('stopping before scope validation closes the startup reservation once', async () => {
  const { recorder, state, badges } = fixture();
  const scope = deferred();
  state.onScope = () => scope.promise;
  const started = assert.rejects(recorder.start(configuration), { name: 'AbortError' });
  const closing = recorder.stopAll();
  assert.equal(recorder.stopAll(), closing);
  scope.resolve();
  await closing;
  await started;
  assert.equal(recorder.active(), false);
  assert.deepEqual(badges, []);
});

test('grant release during pointer setup still closes the capture', async () => {
  const { recorder, state, events, grant } = fixture();
  const installing = Promise.withResolvers();
  const installed = Promise.withResolvers();
  state.onPointer = () => {
    installing.resolve();
    return installed.promise;
  };
  const started = assert.rejects(recorder.start({ ...configuration, pointerOverlay: true }), /Pointer setup failed/);
  await installing.promise;
  grant.abort();
  const closing = recorder.stopAll();
  installed.reject(new Error('Pointer setup failed'));
  await closing;
  await started;
  assert.equal(events.at(-1).type, 'capture-close');
  assert.equal(recorder.active(), false);
});

test('status reports active recording options and clears when idle', async (t) => {
  const { recorder } = fixture();
  t.after(() => recorder.stopAll());

  assert.equal(recorder.status() ?? null, null, 'an idle recorder has no active status');

  await recorder.start({ ...configuration, followNavigation: true, pointerOverlay: true });
  assert.deepEqual(recorder.status(), { followNavigation: true, pointerOverlay: true });

  await recorder.stopAll();
  assert.equal(recorder.status() ?? null, null, 'stopping clears recording status');

  await recorder.start({ ...configuration, followNavigation: false, pointerOverlay: false });
  assert.deepEqual(recorder.status(), { followNavigation: false, pointerOverlay: false });
});
