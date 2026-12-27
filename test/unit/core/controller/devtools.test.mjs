import assert from 'node:assert/strict';
import test from 'node:test';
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
  const { call } = await controllerFixture(t);
  await assert.rejects(call('browser_evaluate', { expression: '1 + 1' }), /Developer tools are unavailable/);
  await assert.rejects(call('browser_console'), /Developer tools are unavailable/);
  await assert.rejects(call('browser_network'), /Developer tools are unavailable/);
});

test('each script runs at once and returns untrusted page content', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, panel } = await controllerFixture(t, { devtools });
  const reply = await call('browser_evaluate', { expression: '  1 +\n\t1  ' });
  assert.deepEqual(reply, { tabId, type: 'number', value: '2', untrustedPageContent: true });
  const [[target]] = devtools.evaluate.mock.calls.map(({ arguments: args }) => args);
  assert.equal(target.expression, '  1 +\n\t1  ', 'the page receives the script exactly as requested');
  assert.equal(target.origin, origin);
  assert.equal(target.documentId, 'root');
  assert.deepEqual(panel().activity[0].copy, { key: 'activityJavascript', values: {} });
  assert.equal(panel().activity[0].site, 'fixture.test');

  const long = `return ${'x'.repeat(400)}`;
  await call('browser_evaluate', { expression: long });
  assert.equal(devtools.evaluate.mock.callCount(), 2);
  assert.equal(devtools.evaluate.mock.calls[1].arguments[0].expression, long, 'a long script is not shortened');
});

// Aborts while the controller is still looking at the document, before it reaches the developer tools.
function abortOnFrameLookup(browser, abort) {
  const { frames } = browser;
  browser.frames = async (id) => {
    abort.abort(new Error('Cancelled'));
    return frames(id);
  };
}

test('a cancelled script never reaches the page', async (t) => {
  const devtools = fakeDevtools(t);
  const { browser, call } = await controllerFixture(t, { devtools });
  const abort = new AbortController();
  abortOnFrameLookup(browser, abort);
  await assert.rejects(call('browser_evaluate', { expression: 'alert(1)' }, abort.signal), /Cancelled/);
  assert.equal(devtools.evaluate.mock.callCount(), 0);
});

test('the first console or network read starts tracking once for the grant', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, panel, share } = await controllerFixture(t, { devtools });
  const first = await call('browser_console', { pattern: 'fail', onlyErrors: true, limit: 5, clear: true });
  assert.deepEqual(first, { tabId, ...page, untrustedPageContent: true });
  assert.deepEqual(panel().activity[0].copy, {
    key: 'activityDiagnostics',
    values: {},
  });
  assert.deepEqual(devtools.readLog.mock.calls[0].arguments, [
    tabId,
    {
      kind: 'console',
      pattern: 'fail',
      urlPattern: undefined,
      onlyErrors: true,
      limit: 5,
      offset: undefined,
      clear: true,
    },
  ]);

  await call('browser_network', { urlPattern: '/api/' });
  assert.equal(devtools.startLog.mock.callCount(), 1, 'a tracked grant reads without starting again');
  assert.equal(devtools.readLog.mock.calls[1].arguments[1].kind, 'network');
  assert.equal(devtools.readLog.mock.calls[1].arguments[1].urlPattern, '/api/');

  await devtools.stopLog(tabId);
  await call('browser_network');
  assert.equal(devtools.startLog.mock.callCount(), 2, 'tracking that Chrome ended starts again');

  await share();
  await call('browser_console');
  assert.equal(devtools.startLog.mock.callCount(), 3, 'a new grant starts its own tracking');
});

test('a cancelled first read starts no tracking and reads nothing', async (t) => {
  const devtools = fakeDevtools(t);
  const { browser, call, panel } = await controllerFixture(t, { devtools });
  const abort = new AbortController();
  abortOnFrameLookup(browser, abort);
  await assert.rejects(call('browser_network', {}, abort.signal), /Cancelled/);
  assert.equal(devtools.startLog.mock.callCount(), 0);
  assert.equal(devtools.readLog.mock.callCount(), 0);
  assert.ok(!panel().activity.some(({ copy }) => copy.key === 'activityDiagnostics'));
});

test('network detail is scoped to the current document after waiting for the browser reply', async (t) => {
  const devtools = fakeDevtools(t);
  const { call, state } = await controllerFixture(t, { devtools });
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
    const { call } = await controllerFixture(t, { devtools });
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
    await assert.rejects(call('browser_console', {}, abort.signal), /Cancelled at startup completion/);
    assert.equal(stopLog.mock.callCount(), 1);
    assert.equal(devtools.tracking(tabId), cleanupFails);
    assert.equal(devtools.readLog.mock.callCount(), 0);
  }
});

test('a log adapter that fails its own setup leaves the grant ready to retry', async (t) => {
  const devtools = fakeDevtools(t);
  const { call } = await controllerFixture(t, { devtools });
  devtools.startLog.mock.mockImplementationOnce(async () => {
    throw new Error('Log unavailable');
  });
  await assert.rejects(call('browser_console'), /Log unavailable/);
  assert.equal(devtools.stopLog.mock.callCount(), 0);
  assert.equal((await call('browser_console')).tracking, true);
});

test('a large evaluation produces a complete redacted artifact instead of truncating the script value', async (t) => {
  const devtools = fakeDevtools(t);
  const payload = 'é'.repeat(200_000);
  const value = JSON.stringify({ password: 'hidden', payload });
  devtools.evaluate.mock.mockImplementation(async () => ({ type: 'object', value }));
  const { call, controller } = await controllerFixture(t, { devtools });
  const reply = await call('browser_evaluate', { expression: 'answer()' });
  assert.equal(reply.omitted, true);
  assert.ok(reply.file.bytes > 400_000);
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
  const fixture = await controllerFixture(t, { devtools });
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
