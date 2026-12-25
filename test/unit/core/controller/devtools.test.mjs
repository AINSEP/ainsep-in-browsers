import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { controllerFixture, origin, owner, tabId } from './fixture.mjs';

const page = { tracking: true, startedAt: 0, entries: [], total: 0, truncated: false };

function fakeDevtools(t) {
  let tracking = false;
  return {
    evaluate: t.mock.fn(async () => ({ type: 'number', value: '2' })),
    startLog: t.mock.fn(async () => {
      tracking = true;
      return { tracking, startedAt: 0 };
    }),
    readLog: t.mock.fn(() => page),
    stopLog: t.mock.fn(async () => {
      tracking = false;
    }),
    tracking: t.mock.fn(() => tracking),
  };
}

test('developer tools require the optional port', async (t) => {
  const { call, panel } = await controllerFixture(t);
  await assert.rejects(call('browser_evaluate', { expression: '1 + 1' }), /Developer tools are unavailable/);
  await assert.rejects(call('browser_console'), /Developer tools are unavailable/);
  await assert.rejects(call('browser_network'), /Developer tools are unavailable/);
  assert.deepEqual(panel().approvals, [], 'nothing asks the user without the port');
});

test('each script needs its own approval and returns untrusted page content', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, approve, panel } = await controllerFixture(t, { devtools });
  const running = call('browser_evaluate', { expression: '  1 +\n\t1  ' });
  const review = await approve();
  assert.equal(review.description, `Run JavaScript on ${origin}: 1 + 1`, 'line breaks cannot hide part of the script');
  assert.deepEqual(await running, { tabId, type: 'number', value: '2', untrustedPageContent: true });
  const [[target]] = devtools.evaluate.mock.calls.map(({ arguments: args }) => args);
  assert.equal(target.expression, '  1 +\n\t1  ', 'the page receives the script exactly as requested');
  assert.equal(target.origin, origin);
  assert.equal(target.documentId, 'root');
  assert.deepEqual(panel().activity[0].copy, { key: 'activityJavascript', values: { origin: 'https://fixture.test' } });

  const long = `return ${'x'.repeat(400)}`;
  const second = call('browser_evaluate', { expression: long });
  const { description } = await approve();
  assert.ok(description.endsWith(`… (${long.length - 300} more characters not shown)`), description);
  assert.ok(description.includes(long.slice(0, 300)), 'the start of a long script is shown');
  await second;
  assert.equal(devtools.evaluate.mock.callCount(), 2, 'a second script asks again');
});

test('a declined or cancelled script never reaches the page', async (t) => {
  const devtools = fakeDevtools(t);
  const { controller, call, approve } = await controllerFixture(t, { devtools });
  const declined = call('browser_evaluate', { expression: 'alert(1)' });
  await approve(false);
  await assert.rejects(declined, /JavaScript run declined or cancelled/);

  const abort = new AbortController();
  const cancelled = call('browser_evaluate', { expression: 'alert(1)' }, abort.signal);
  const [review] = await waitForApproval(controller);
  controller.finishApproval(review.id, true);
  abort.abort(new Error('Cancelled'));
  await assert.rejects(cancelled, /Cancelled/, 'a call cancelled after approval stops before the page');
  assert.equal(devtools.evaluate.mock.callCount(), 0);
});

test('the first console or network read asks once to start tracking for the grant', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, approve, panel, share } = await controllerFixture(t, { devtools });
  const first = call('browser_console', { pattern: 'fail', onlyErrors: true, limit: 5, clear: true });
  const review = await approve();
  assert.equal(review.description, `Let this session read console messages and network requests on ${origin}?`);
  assert.deepEqual(await first, { tabId, ...page, untrustedPageContent: true });
  assert.deepEqual(panel().activity[0].copy, {
    key: 'activityDiagnostics',
    values: { origin: 'https://fixture.test' },
  });
  assert.deepEqual(devtools.readLog.mock.calls[0].arguments, [
    tabId,
    { origin, kind: 'console', pattern: 'fail', urlPattern: undefined, onlyErrors: true, limit: 5, clear: true },
  ]);

  await call('browser_network', { urlPattern: '/api/' });
  assert.equal(panel().approvals.length, 0, 'a tracked grant reads without asking again');
  assert.equal(devtools.startLog.mock.callCount(), 1);
  assert.equal(devtools.readLog.mock.calls[1].arguments[1].kind, 'network');
  assert.equal(devtools.readLog.mock.calls[1].arguments[1].urlPattern, '/api/');

  await devtools.stopLog(tabId);
  const restarted = call('browser_network');
  await approve();
  await restarted;
  assert.equal(devtools.startLog.mock.callCount(), 2, 'tracking that Chrome ended needs approval again');

  await share();
  const shared = call('browser_console');
  await approve();
  await shared;
  assert.equal(devtools.startLog.mock.callCount(), 3, 'a new grant needs approval again');
});

test('declined tracking reads nothing', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, approve } = await controllerFixture(t, { devtools });
  const declined = call('browser_network');
  await approve(false);
  await assert.rejects(declined, /Console and network access declined or cancelled/);
  assert.equal(devtools.startLog.mock.callCount(), 0);
  assert.equal(devtools.readLog.mock.callCount(), 0);
});

async function waitForApproval(controller) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const { approvals } = controller.stateFor(owner, { id: tabId, url: `${origin}/start` });
    if (approvals.length) return approvals;
    await setImmediate();
  }
  assert.fail('The call did not request approval.');
}

test('network detail is scoped to the current document after waiting for the browser reply', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, state } = await controllerFixture(t, { devtools }, { reviewActions: false });
  await call('browser_network', { detail: true });
  assert.equal(devtools.readLog.mock.calls[0].arguments[1].detail, true);
  devtools.readLog.mock.mockImplementation(async () => {
    state.frames[0] = { ...state.frames[0], documentId: 'new-root' };
    return page;
  });
  await assert.rejects(call('browser_network', { detail: true }), /page or session changed/);
});

test('cancellation at the end of log startup stops an already published adapter log', async (t) => {
  for (const cleanupFails of [false, true]) {
    const devtools = fakeDevtools(t);
    const { call, approve } = await controllerFixture(t, { devtools });
    const abort = new AbortController();
    const { startLog, stopLog } = devtools;
    devtools.startLog = async (target) => {
      await startLog(target);
      abort.abort(new Error('Cancelled at startup completion'));
      target.signal.throwIfAborted();
    };
    if (cleanupFails) {
      stopLog.mock.mockImplementationOnce(async () => {
        throw new Error('Adapter already stopped');
      });
    }
    const result = assert.rejects(call('browser_console', {}, abort.signal), /Cancelled at startup completion/);
    await approve();
    await result;
    assert.equal(stopLog.mock.callCount(), 1);
    assert.equal(devtools.tracking(tabId), cleanupFails);
    assert.equal(devtools.readLog.mock.callCount(), 0);
  }
});

test('a log adapter that fails its own setup leaves the grant ready to retry', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, approve } = await controllerFixture(t, { devtools });
  devtools.startLog.mock.mockImplementationOnce(async () => {
    throw new Error('Log unavailable');
  });
  const result = assert.rejects(call('browser_console'), /Log unavailable/);
  await approve();
  await result;
  assert.equal(devtools.stopLog.mock.callCount(), 0);
  const retry = call('browser_console');
  await approve();
  assert.equal((await retry).tracking, true);
});

test('a large evaluation produces a complete redacted artifact instead of truncating the script value', async (t) => {
  const devtools = fakeDevtools(t);
  const payload = 'é'.repeat(90_000);
  const value = JSON.stringify({ password: 'hidden', payload });
  devtools.evaluate.mock.mockImplementation(async () => ({ type: 'object', value }));
  const { call, controller } = await controllerFixture(t, { devtools }, { reviewActions: false });
  const reply = await call('browser_evaluate', { expression: 'answer()' });
  assert.equal(reply.omitted, true);
  assert.ok(reply.file.bytes > 180_000);
  assert.equal(reply.value, undefined);
  const recovered = await controller.call(owner, 'browser_artifact', {
    args: { action: 'read', fileId: reply.file.fileId },
  });
  assert.match(recovered.text, /"password":"\[redacted\]"/);
  assert.ok(recovered.nextOffset);
  assert.equal(reply.file.bytes, Buffer.byteLength(JSON.stringify({ password: '[redacted]', payload })));
  assert.equal(devtools.evaluate.mock.callCount(), 1);
});

test('ref evaluation uses the registered document and exports typed non-JSON values', async (t) => {
  const devtools = fakeDevtools(t);
  const { childRef } = await import('./fixture.mjs');
  const deliver = t.mock.fn();
  devtools.evaluateElement = t.mock.fn(async ({ documentId, deliver: handoff }) => {
    assert.equal(documentId, 'child');
    await handoff();
    return { type: 'bigint', description: '12n' };
  });
  const fixture = await controllerFixture(t, { devtools }, { reviewActions: false });
  const original = fixture.browser.runInPage;
  fixture.browser.runInPage = async (tab, document, operation) => {
    if (operation.kind === 'deliver-ref') {
      deliver(document, operation);
      return { delivered: true };
    }
    return original(tab, document, operation);
  };
  await fixture.call('browser_snapshot');
  const result = await fixture.call('browser_evaluate', {
    expression: 'node => 12n',
    ref: childRef,
    output: 'artifact',
  });
  const artifact = await fixture.controller.call(owner, 'browser_artifact', {
    args: { action: 'read', fileId: result.file.fileId },
  });
  assert.deepEqual(JSON.parse(artifact.text), { type: 'bigint', description: '12n' });
  assert.equal(deliver.mock.calls[0].arguments[1].ref, childRef);
  assert.equal(devtools.evaluate.mock.callCount(), 0);
});
