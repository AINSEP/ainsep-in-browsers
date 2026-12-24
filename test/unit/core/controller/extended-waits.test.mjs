import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { validateCall } from '../../../../src/protocol/tools.js';
import { controllerFixture, origin, ref, tabId } from './fixture.mjs';

async function poll({ timers, state }) {
  await setImmediate();
  const entry = [...timers].find(([timer]) => timer.delay <= 200);
  assert.ok(entry, 'the wait scheduled a poll');
  timers.delete(entry[0]);
  state.now += entry[0].delay;
  entry[1]();
}

test('navigation waits only match an active top-level document at the intended destination', async (t) => {
  const env = await controllerFixture(t);
  const { call, root, child, state, tab, controller } = env;
  const until = 'navigation_committed';
  await assert.rejects(call('browser_wait', { until, url: 'file:///fixture' }), /HTTP\(S\) destination/);
  const destination = origin + '/next?private=value';
  state.frames = null;
  const waiting = call('browser_wait', { until, url: destination });
  for (const candidates of [
    [child, { ...root, documentLifecycle: 'cached' }],
    [{ ...root, documentId: '' }],
    [{ ...root, url: destination }],
    [root],
  ]) {
    await setImmediate();
    state.frames = candidates;
    await poll(env);
  }
  await setImmediate();
  tab.url = destination;
  state.frames = [{ ...root, url: destination }];
  await poll(env);
  await setImmediate();
  state.frames = [{ ...root, url: destination, documentId: 'new-root' }];
  controller.frameChanged({ tabId, ...state.frames[0] });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, until, conditionMet: true, url: origin + '/next' });

  const reload = call('browser_wait', { until });
  await setImmediate();
  state.frames = [{ ...state.frames[0], documentId: 'reload' }];
  await poll(env);
  assert.deepEqual(await reload, { tabId, until, conditionMet: true, url: origin + '/next' });
});

test('navigation waits tolerate provisional pages while other tab waits keep their existing error', async (t) => {
  const env = await controllerFixture(t);
  const { call, tab, state, root, controller } = env;
  tab.url = 'about:blank';
  tab.status = 'loading';
  state.frames = undefined;
  await assert.rejects(call('browser_wait', { until: 'url_changed' }), /page is still changing/);
  const until = 'navigation_committed';
  const waiting = call('browser_wait', { until });
  await setImmediate();
  tab.url = root.url;
  tab.status = 'complete';
  state.frames = [root];
  controller.frameChanged({ tabId, ...root });
  await poll(env);
  assert.deepEqual(await waiting, { tabId, until, conditionMet: true, url: root.url });
});

test('download waits track exact IDs on the owning tab and report completion, timeouts and failures', async (t) => {
  const file = { path: '/fixture/report.csv', filename: 'report.csv', bytes: 8 };
  const id = 7;
  let downloadState = { state: 'in_progress' };
  const files = {
    download: t.mock.fn(async () => ({ downloadId: id, started: true })),
    readDownload: t.mock.fn(async () => downloadState),
  };
  const env = await controllerFixture(t, { files }, { reviewActions: false });
  const { call } = env;
  const until = 'download_complete';
  const wait = (downloadId = id, timeoutMs) =>
    call('browser_wait', { until, downloadId, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  await assert.rejects(wait(), /downloadId from browser_download or a click receipt in this shared tab/);
  assert.deepEqual(await call('browser_download', { url: origin + '/file', startOnly: true }), {
    tabId,
    downloadId: id,
    started: true,
  });
  assert.equal(files.download.mock.calls[0].arguments[0].startOnly, true);
  await assert.rejects(wait(id + 1), /downloadId from browser_download or a click receipt in this shared tab/);
  const elapsed = wait(id, 50);
  await poll(env);
  assert.deepEqual(await elapsed, { tabId, conditionMet: false, until, timedOut: true, scanLimited: false });

  const pending = wait();
  await setImmediate();
  downloadState = { state: 'complete', ...file };
  await poll(env);
  assert.deepEqual(await pending, { tabId, conditionMet: true, until, downloadId: id, ...file });
  assert.ok(files.readDownload.mock.calls.every(({ arguments: args }) => args[0] === id));
  downloadState = { state: 'interrupted' };
  await assert.rejects(wait(), { message: 'Download 7 was interrupted.' });
  downloadState = { state: undefined };
  await assert.rejects(wait(), { message: 'Download 7 is no longer available.' });
});

test('selector waits keep probing the same scoped document for the requested state', async (t) => {
  const env = await controllerFixture(t);
  const { browser, call } = env;
  const ops = [];
  browser.runInPage = async (id, documentId, operation) => {
    ops.push({ id, documentId, operation });
    return { matched: ops.length === 2 };
  };
  const until = 'enabled';
  const selector = '#late';
  const pending = call('browser_wait', { until, selector });
  await poll(env);
  assert.deepEqual(await pending, { tabId, conditionMet: true, until });
  const expected = {
    id: tabId,
    documentId: 'root',
    operation: { kind: 'verify-selector', selector, condition: until, origin },
  };
  assert.deepEqual(ops, [expected, expected]);
});

test('extended wait validation preserves the distinct targets and rejects mixed inputs', () => {
  const url = origin + '/next';
  const query = 'text';
  const frameId = 0;
  const value = '';
  const selector = '#field';
  const downloadId = 0;
  const invalidWaits = [
    { until: 'network_idle', downloadId },
    ...[{ query }, { ref }, { url }, { value }].map((extra) => ({ until: 'visible', selector, ...extra })),
    { until: 'present', selector },
    ...[{ query }, { ref }, { frameId }, { value }].map((extra) => ({ until: 'navigation_committed', ...extra })),
    { until: 'download_complete' },
    ...[{ query }, { ref }, { frameId }, { value }, { url }].map((extra) => ({
      until: 'download_complete',
      downloadId,
      ...extra,
    })),
  ];
  for (const args of invalidWaits)
    assert.throws(() => validateCall('browser_wait', { tabId, ...args }), /wait|selector|downloadId/i);
  for (const args of [
    { until: 'visible', selector, frameId },
    { until: 'download_complete', downloadId },
    { until: 'navigation_committed', url },
  ]) {
    assert.deepEqual(validateCall('browser_wait', { tabId, ...args }), { tabId, ...args });
  }
});

test('a missed initial root needs a real commit and the deadline probe sees it', async (t) => {
  const env = await controllerFixture(t);
  const { call, state, controller, root } = env;
  state.frames = null;
  const waiting = call('browser_wait', { until: 'navigation_committed', timeoutMs: 250 });
  await setImmediate();
  state.frames = [root];
  await poll(env);
  await setImmediate();
  controller.frameChanged({ tabId, ...root });
  await poll(env);
  assert.ok((await waiting).conditionMet);
});

test('URL change waits reject invalid starting URLs instead of waiting from the current URL', async (t) => {
  const { call } = await controllerFixture(t);
  for (const url of ['not a URL', 'https://[']) {
    const pending = call('browser_wait', { until: 'url_changed', url });
    // Validation must reject before the first poll, which would otherwise wait on the fixture clock.
    await assert.rejects(Promise.race([pending, setImmediate()]), {
      message: 'Use a valid starting URL for a URL change wait.',
      failure: { code: 'NAVIGATION_CHANGED', retryable: false },
    });
  }
});

test('URL waits normalize the initial URL and release a sleeping timer on abort', async (t) => {
  const { call, tab, timers } = await controllerFixture(t);
  tab.url = origin + '/';
  const abort = new AbortController();
  const pending = call('browser_wait', { until: 'url_changed', url: origin }, abort.signal);
  await setImmediate();
  assert.ok(timers.size);
  abort.abort(new Error('Cancelled'));
  await assert.rejects(pending, /Cancelled/);
  assert.equal(timers.size, 0);
});

test('URL change compares any parseable starting location without navigating to it', async (t) => {
  const { call } = await controllerFixture(t);
  const until = 'url_changed';
  for (const url of ['file:///fixture', 'about:blank', 'data:text/plain,fixture', 'custom:page']) {
    assert.deepEqual(await call('browser_wait', { until, url }), { tabId, until, conditionMet: true });
  }
});
