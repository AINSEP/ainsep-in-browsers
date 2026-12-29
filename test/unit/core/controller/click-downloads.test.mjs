import assert from 'node:assert/strict';
import test from 'node:test';
import { clickOutcome, watchActivation, watchClickDownload } from '../../../../src/core/controller/click-downloads.js';
import { createTabFeatures } from '../../../../src/core/controller/tab-features.js';
import { controllerFixture, origin, ref, tabId } from './fixture.mjs';

const click = { tabId, action: 'click', origin, destination: origin + '/report' };

function watcher(t, receipt = {}) {
  const stopped = Promise.withResolvers();
  const stop = t.mock.fn(() => stopped.resolve());
  const finish = t.mock.fn(async () => receipt);
  const watchStartedDownload = t.mock.fn(() => ({ finish, stop }));
  const downloadIds = new Set();
  const lifetime = new AbortController();
  const developer = { lifetime, features: createTabFeatures(lifetime.signal) };
  const context = { files: { watchStartedDownload }, tabs: new Map([[tabId, { downloadIds, developer }]]) };
  return { context, downloadIds, lifetime, watchStartedDownload, finish, stop, stopped: stopped.promise };
}

test('only gestures that activate a control watch for downloads', (t) => {
  const { context, watchStartedDownload } = watcher(t);
  for (const action of ['right', 'hover', 'drag', 'type']) {
    assert.equal(watchClickDownload(context, { ...click, action }), undefined, action);
  }
  assert.equal(watchClickDownload({ tabs: context.tabs }, click), undefined, 'no file port');
  assert.equal(watchClickDownload({ ...context, files: {} }, click), undefined, 'no download watch');
  assert.equal(watchStartedDownload.mock.callCount(), 0);
  const call = new AbortController();
  for (const action of ['click', 'double']) assert.ok(watchClickDownload(context, { ...click, action }, call.signal));
  const [{ signal, ...scope }] = watchStartedDownload.mock.calls[0].arguments;
  assert.deepEqual(scope, { origin, destination: click.destination });
  watchStartedDownload.mock.mockImplementationOnce(() => undefined);
  assert.equal(watchClickDownload(context, click), undefined, 'a port can decline to observe a click');
  call.abort();
  assert.equal(signal.aborted, true);
});

test('downloads reported by a click can be followed with browser_wait', async (t) => {
  for (const [receipt, ids] of [
    [{}, []],
    [{ download: { downloadId: 5 } }, [5]],
    [{ download: { uncertain: true, downloadIds: [5, 6] } }, [5, 6]],
  ]) {
    const { context, downloadIds } = watcher(t, receipt);
    assert.deepEqual(await watchClickDownload(context, click).finish(), receipt);
    assert.deepEqual([...downloadIds], ids);
  }
});

test('a click waits for a navigation and a download at the same time', async (t) => {
  const download = watcher(t, { download: { downloadId: 5 } });
  const { promise: commit, resolve } = Promise.withResolvers();
  const navigation = { wait: t.mock.fn(() => commit) };
  const pending = clickOutcome({ dispatched: true }, { navigation, download });
  assert.deepEqual([navigation.wait.mock.callCount(), download.finish.mock.callCount()], [1, 1]);
  resolve();
  assert.deepEqual(await pending, { dispatched: true, download: { downloadId: 5 } });
  assert.equal(download.stop.mock.callCount(), 0, 'keep collecting without a navigation');
});

test('activating a control watches navigation and downloads, and stop ends both', async (t) => {
  const { context, stop } = watcher(t);
  const clickNavigations = new Map();
  const ports = { ...context, clickNavigations, setTimer: () => 1, clearTimer() {} };
  const activation = watchActivation(ports, click);
  assert.equal(clickNavigations.size, 1);
  activation.stop();
  assert.equal(clickNavigations.size, 0);
  assert.equal(stop.mock.callCount(), 1);
  const idle = watchActivation(ports, { ...click, action: 'press', key: 'Tab' });
  assert.deepEqual([idle.navigation, idle.download], [undefined, undefined]);
  idle.stop();
});

test('a navigation ends the download wait', async (t) => {
  const download = watcher(t);
  download.finish = () => download.stopped.then(() => ({}));
  const navigation = { wait: async () => ({ url: origin + '/next', committed: true }) };
  const receipt = await clickOutcome({ dispatched: true }, { navigation, download });
  assert.equal(receipt.navigated, true);
  assert.equal(download.stop.mock.callCount(), 1);
});

test('a same-document URL change keeps observing a download started by the click', async (t) => {
  const started = Promise.withResolvers();
  const stop = t.mock.fn(() => started.resolve({}));
  const files = { watchStartedDownload: () => ({ finish: () => started.promise, stop }) };
  const { browser, call, controller, finishReceipt, tab } = await controllerFixture(t, { files });
  const run = browser.runInPage;
  browser.runInPage = async (id, documentId, operation) => {
    if (operation.kind === 'inspect') return { role: 'link', label: 'Download', signature: 'link' };
    if (operation.kind === 'act') {
      tab.url += '#download';
      controller.tabChanged(tabId, { url: tab.url });
      return { dispatched: true };
    }
    return run(id, documentId, operation);
  };
  await call('browser_snapshot');
  const clicking = call('browser_click', { ref });
  await finishReceipt();
  started.resolve({ download: { downloadId: 5 } });
  const receipt = await clicking;
  assert.deepEqual(receipt.download, { downloadId: 5 });
  assert.equal(receipt.navigated, true);
  assert.equal(receipt.observed, 'The tab URL changed after the action.');
});

test('an open dialog or an undelivered click does not wait for a download', async (t) => {
  for (const result of [{ dispatched: 'queued', requiresDialog: true }, { dispatched: false }]) {
    const download = watcher(t);
    assert.deepEqual(await clickOutcome(result, { download }), result);
    assert.equal(download.finish.mock.callCount(), 0);
  }
  assert.deepEqual(await clickOutcome({ dispatched: true }, {}), { dispatched: true }, 'no watch');
});

test('releasing a grant stops its watch and discards a late download receipt', async (t) => {
  const { context, downloadIds, lifetime, stop } = watcher(t, { download: { downloadId: 5 } });
  const watch = watchClickDownload(context, click);
  const pending = watch.finish();
  lifetime.abort(new Error('Released'));
  await assert.rejects(pending, /Released/);
  await watch.stop();
  assert.equal(stop.mock.callCount(), 1);
  assert.deepEqual([...downloadIds], []);
});

test('the click receipt supplies a share watch to the browser_wait dispatcher', async (t) => {
  const files = {
    watchStartedDownload: () => ({ finish: async () => ({}), stop() {} }),
    onStartedDownload: () => () => {},
    findStartedDownloads: async () => [{ id: 3, referrer: origin + '/page', filename: 'late.txt', state: 'complete' }],
  };
  const fixture = await controllerFixture(t, { files });
  const run = fixture.browser.runInPage;
  fixture.browser.runInPage = async (id, documentId, op) => {
    if (op.kind === 'inspect') return { role: 'button', label: 'Download', signature: 'same' };
    if (op.kind === 'act') return { dispatched: true };
    return run(id, documentId, op);
  };
  await fixture.call('browser_snapshot');
  const clicking = fixture.call('browser_click', { ref });
  await fixture.finishReceipt();
  const { downloadWatchId } = await clicking;
  assert.ok(downloadWatchId);
  const watching = await fixture.call('browser_wait', { until: 'download_started', watchId: downloadWatchId });
  assert.equal(watching.download.downloadId, 3);
  assert.equal(watching.download.filename, 'late.txt');
  assert.deepEqual(await clickOutcome({ dispatched: false }, { download: { id: downloadWatchId } }), {
    dispatched: false,
  });
});

test('an undispatched click discards its watch before it can compete with other actions', async (t) => {
  const { context } = watcher(t);
  const watches = new Map();
  context.tabs.get(tabId).downloadWatches = watches;
  Object.assign(context.files, { findStartedDownloads() {}, onStartedDownload() {} });
  Object.assign(context, { now: () => 1, newId: () => 'one' });
  const download = watchClickDownload(context, click);
  assert.equal(watches.size, 1);
  assert.deepEqual(await clickOutcome({ dispatched: false }, { download }), { dispatched: false });
  await download.stop();
  assert.equal(watches.size, 0);
});
