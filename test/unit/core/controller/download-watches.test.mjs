import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDownloadObservation, waitForStartedDownload } from '../../../../src/core/controller/download-watches.js';
import { attributeStartedDownload, createStartedDownloadWatch } from '../../../../src/core/started-download.js';

const origin = 'https://fixture.test';
const destination = origin + '/file';
const tabId = 7;
const owner = 'agent:test';
const until = 'download_started';

function fixture(t) {
  const listeners = new Set();
  const lifetime = new AbortController();
  const state = { owner, developer: { lifetime }, downloadIds: new Set(), downloadWatches: new Map() };
  const files = {
    onStartedDownload(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    findStartedDownloads: t.mock.fn(async () => []),
  };
  let ids = 0;
  const context = {
    tabs: new Map([[tabId, state]]),
    clients: new Map([[owner, {}]]),
    files,
    now: Date.now,
    newId: () => String(++ids),
    setTimer: setTimeout,
    clearTimer: clearTimeout,
  };
  const watch = createDownloadObservation(context, { tabId, origin, destination });
  const wait = (overrides = {}) =>
    waitForStartedDownload(context, owner, {
      input: { tabId, until, watchId: watch.id },
      deadline: Date.now() + 1000,
      ...overrides,
    });
  const started = (id, url = destination) => ({ id, url, startedAt: watch.startedAt + 1, state: 'in_progress' });
  const publish = (item) => listeners.forEach((listen) => listen(item));
  return { files, state, wait, watch, context, lifetime, started, publish, listeners };
}

test('later waits subscribe before history, deduplicate and preserve pending download details', async (t) => {
  const { files, state, wait, watch, started, publish, listeners } = fixture(t);
  files.findStartedDownloads.mock.mockImplementationOnce(async ({ startedAt }) => {
    assert.equal(startedAt, watch.startedAt);
    assert.equal(listeners.size, 1);
    publish(started(8));
    return [{ ...started(8), filename: 'report.csv', mimeType: 'text/csv', bytes: 12, complete: false }];
  });
  assert.deepEqual(await wait(), {
    tabId,
    until,
    conditionMet: true,
    download: {
      downloadId: 8,
      path: undefined,
      filename: 'report.csv',
      mimeType: 'text/csv',
      bytes: 12,
      complete: false,
      state: 'in_progress',
      attribution: 'destination',
    },
  });
  assert.deepEqual([...state.downloadIds], [8]);
  assert.equal(listeners.size, 0);
});

test('a wait can wake for a later start and share loss interrupts a subsequent wait', async (t) => {
  const { wait, lifetime, started, publish, listeners } = fixture(t);
  const pending = wait();
  await setImmediate();
  publish(started(11));
  assert.equal((await pending).download.downloadId, 11);
  const ending = assert.rejects(wait(), { message: 'Released share.' });
  await setImmediate();
  lifetime.abort(new Error('Released share.'));
  await ending;
  await setImmediate();
  assert.equal(listeners.size, 0);
});

test('an initial download remains eligible when browser history was cleared', async (t) => {
  const { wait, watch } = fixture(t);
  watch.initialIds.add(14);
  const result = await wait({ deadline: Date.now() + 10 });
  assert.equal(result.download.uncertain, true);
  assert.deepEqual(result.download.downloadIds, [14]);
  assert.equal(result.download.candidates[0].attribution, 'observed');
});

test('an earlier observed ID cannot override a stronger watch attribution', async (t) => {
  const { context, files, wait, watch, started } = fixture(t);
  watch.destination = undefined;
  watch.initialIds.add(14);
  const stronger = createDownloadObservation(context, { tabId, origin, destination });
  stronger.startedAt = watch.startedAt;
  files.findStartedDownloads.mock.mockImplementationOnce(async () => [{ ...started(14), referrer: `${origin}/page` }]);
  assert.deepEqual(await wait({ deadline: Date.now() + 10 }), { tabId, until, conditionMet: false, timedOut: true });
});

test('a wait returns all plausible downloads and expires without forgetting the watch', async (t) => {
  const { files, wait, started, watch, listeners, state } = fixture(t);
  files.findStartedDownloads.mock.mockImplementationOnce(() => new Promise(() => {}));
  assert.deepEqual(await wait({ deadline: Date.now() + 10 }), { tabId, until, conditionMet: false, timedOut: true });
  assert.equal(listeners.size, 0);
  files.findStartedDownloads.mock.mockImplementationOnce(async () => [
    { ...started(4, 'https://files.fixture.test/unrelated'), referrer: origin + '/page', state: 'interrupted' },
    started(5, `blob:${origin}/report`),
  ]);
  const found = await wait();
  assert.equal(found.download.uncertain, true);
  assert.equal(found.download.candidates[0].state, 'interrupted');
  assert.deepEqual(found.download.downloadIds, [4, 5]);
  assert.deepEqual([...state.downloadIds], [4, 5]);
  state.downloadWatches.delete(watch.id);
  await assert.rejects(wait(), /watchId from a click/i);
});

test('exact destination beats site attribution and ambiguous matches stay marked', () => {
  const a = { destination, startedAt: 5, origin };
  const b = { startedAt: 5, origin };
  const later = { ...a, startedAt: 11 };
  const file = { url: destination, referrer: origin + '/', startedAt: 10 };
  assert.equal(attributeStartedDownload([a, b], b, file), undefined);
  assert.deepEqual(attributeStartedDownload([a, b, later], a, file), {
    attribution: 'destination',
    uncertain: false,
  });
  assert.deepEqual(attributeStartedDownload([b, { ...b }], b, file), { attribution: 'origin', uncertain: true });
  assert.deepEqual(attributeStartedDownload([a], a, { url: 'https://elsewhere.test/file', startedAt: 10 }), {
    attribution: 'timing',
    uncertain: true,
  });
  assert.equal(attributeStartedDownload([a], a, { ...file, byExtensionId: 'same-extension' }), undefined);
  assert.equal(attributeStartedDownload([a], a, { ...file, startedAt: 4 }), undefined);
});

test('a later click on the same tab takes equal evidence only for downloads started after it', () => {
  const first = { tabId, startedAt: 5, origin };
  const second = { ...first, startedAt: 7 };
  const download = { url: destination, referrer: origin, startedAt: 8 };
  assert.equal(attributeStartedDownload([first, second], first, download), undefined);
  assert.deepEqual(attributeStartedDownload([second, first], second, download), {
    attribution: 'origin',
    uncertain: false,
  });
  assert.deepEqual(attributeStartedDownload([first, second], first, { ...download, startedAt: 6 }), {
    attribution: 'origin',
    uncertain: false,
  });
  const sameTick = { ...second };
  assert.equal(attributeStartedDownload([first, second, sameTick], second, download), undefined);
});

test('a long-lived share retains only the most recent click watches', async (t) => {
  const { context, state, wait } = fixture(t);
  for (let click = 0; click <= 1_000; click++) createDownloadObservation(context, { tabId, origin, destination });
  assert.equal(state.downloadWatches.size, 1_000);
  await assert.rejects(wait(), /watchId from a click/i);
});

test('event subscribers share one browser listener and stop getting items after disposal', (t) => {
  const bound = t.mock.fn();
  const files = createStartedDownloadWatch({ onCreated: bound }, {});
  const first = t.mock.fn();
  const second = t.mock.fn();
  const stop = files.onStartedDownload(first);
  files.onStartedDownload(second);
  assert.equal(bound.mock.callCount(), 1);
  const [event] = bound.mock.calls[0].arguments;
  const item = { id: 2, url: destination };
  event(item);
  stop();
  event({ id: 3, url: destination });
  assert.deepEqual(
    first.mock.calls.map(({ arguments: [entry] }) => entry.id),
    [2],
  );
  assert.deepEqual(
    second.mock.calls.map(({ arguments: [entry] }) => entry.id),
    [2, 3],
  );
});

test('download attribution handles opaque data and rejects a known different source', () => {
  const observation = { startedAt: 8, origin };
  const active = [observation];
  assert.deepEqual(
    attributeStartedDownload(active, observation, { id: 2, url: 'data:text/plain,fixture', startedAt: 10 }),
    {
      attribution: 'timing',
      uncertain: true,
    },
  );
  assert.equal(
    attributeStartedDownload(active, observation, { id: 3, referrer: 'https://different.test/', startedAt: 10 }),
    undefined,
  );
  assert.equal(attributeStartedDownload(active, observation, undefined), undefined);
});

test('a timing-only download does not end a wait before a destination match', async (t) => {
  const { wait, files, started, publish } = fixture(t);
  files.findStartedDownloads.mock.mockImplementationOnce(async () => [started(4, 'https://another-tab.test/file')]);
  const result = wait();
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  await setImmediate();
  assert.equal(settled, false);
  publish(started(5));
  const { download } = await result;
  assert.equal(download.downloadId, 5);
  assert.equal(download.attribution, 'destination');
  assert.ok(download.candidates.some(({ downloadId, uncertain }) => downloadId === 4 && uncertain));
});

test('timing-only matches are returned at expiry with their cross-tab uncertainty', async (t) => {
  const { wait, files, started } = fixture(t);
  files.findStartedDownloads.mock.mockImplementationOnce(async () => [started(4, 'https://another-tab.test/file')]);
  const { download } = await wait({ deadline: Date.now() + 15 });
  assert.equal(download.uncertain, true);
  assert.deepEqual(download.downloadIds, [4]);
  assert.match(download.observed, /may come from another tab/u);
});

test('equally plausible active watches in two shares report uncertainty for both', async (t) => {
  const { context, state, watch, wait, files, started } = fixture(t);
  const otherOwner = 'agent:other';
  const otherTab = tabId + 1;
  const second = { ...state, owner: otherOwner, downloadWatches: new Map(), downloadIds: new Set() };
  context.tabs.set(otherTab, second);
  context.clients.set(otherOwner, {});
  const other = createDownloadObservation(context, { tabId: otherTab, origin, destination });
  watch.startedAt = other.startedAt;
  files.findStartedDownloads.mock.mockImplementation(async () => [{ ...started(8), startedAt: watch.startedAt + 5 }]);
  const first = await wait();
  const next = await waitForStartedDownload(context, otherOwner, {
    input: { tabId: otherTab, until, watchId: other.id },
    deadline: Date.now() + 1000,
  });
  assert.equal(first.download.uncertain, true);
  assert.equal(next.download.uncertain, true);
});

test('a call cancellation preserves initial candidates and detaches the pending listener', async (t) => {
  const { wait, files, started, watch, listeners } = fixture(t);
  watch.initialIds.add(12);
  files.findStartedDownloads.mock.mockImplementationOnce(async () => [started(12)]);
  assert.equal((await wait()).download.attribution, 'destination');
  watch.initialIds.clear();
  const call = new AbortController();
  const pending = assert.rejects(wait({ signal: call.signal }), /Call ended/u);
  await setImmediate();
  call.abort(new Error('Call ended'));
  await pending;
  assert.equal(listeners.size, 0);
  assert.deepEqual(attributeStartedDownload([watch], watch, { id: 5, referrer: 'about:blank' }), {
    attribution: 'timing',
    uncertain: true,
  });
});
