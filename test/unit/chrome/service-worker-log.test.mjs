import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { maxEntries } from '../../../src/core/activity-log.js';
import { openWorkerLog } from '../../../src/chrome/service-worker-log.js';

test('worker logs match the controlling script and are released when its target goes away', async () => {
  const origin = 'https://fixture.test';
  const scriptUrl = origin + '/worker.js';
  let controller = null;
  let visit;
  let childEvent;
  let domainReleased = false;
  let watchReleased = false;
  const calls = [];
  const api = {};
  const lease = {
    watchTargets(types, callback) {
      assert.deepEqual(types, ['service_worker']);
      visit = callback;
      return {
        ready: Promise.resolve(),
        release: async () => {
          watchReleased = true;
        },
      };
    },
    check() {},
  };
  const state = { lease, newId: () => 'worker-id' };
  const scope = {
    tabId: 7,
    readWorker: async () => ({ scriptUrl: controller }),
    getFrames: async () => [{ frameId: 0, documentId: 'root', documentLifecycle: 'active', url: origin + '/' }],
  };
  const observer = await openWorkerLog(api, state, { scope, report: (result) => calls.push(result) });
  assert.equal((await observer.coverage()).coverage, 'unavailable');
  controller = scriptUrl;
  assert.equal((await observer.coverage()).coverage, 'unavailable');
  const dispose = visit({
    info: { url: scriptUrl, targetId: 'worker-1' },
    listen(callback) {
      childEvent = callback;
      return () => {};
    },
    domains: {
      hold() {
        return {
          ready: Promise.resolve(),
          release: async () => {
            domainReleased = true;
          },
        };
      },
    },
  });
  assert.equal((await observer.coverage()).coverage, 'associated-workers');
  childEvent('Runtime.executionContextCreated', {});
  childEvent('Runtime.consoleAPICalled', { args: [] });
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].workerId, 'worker-id');
  childEvent('Runtime.consoleAPICalled', { args: [] });
  observer.changed();
  await setImmediate();
  assert.equal(calls.length, 1, 'a queued check from the previous document cannot publish');
  controller = origin + '/new-worker.js';
  observer.changed();
  childEvent('Runtime.consoleAPICalled', { args: [] });
  await setImmediate();
  assert.equal(calls.length, 1);
  assert.equal((await observer.coverage()).coverage, 'unavailable');
  await dispose();
  assert.ok(domainReleased);
  await observer.close();
  assert.ok(watchReleased);
});

test('worker log overflow creates one gap and a stopped observer abandons its pending association check', async () => {
  const origin = 'https://fixture.test';
  let frameRead = Promise.withResolvers();
  let readCount = 0;
  let probes = 0;
  let forward;
  const reports = [];
  const dropped = [];
  const scope = {
    tabId: 7,
    getFrames() {
      readCount++;
      return frameRead.promise;
    },
    async readWorker() {
      probes++;
      return { scriptUrl: origin + '/worker.js' };
    },
  };
  const child = {
    info: { targetId: 'worker', url: origin + '/worker.js' },
    listen(listener) {
      forward = listener;
      return () => {};
    },
    domains: { hold: () => ({ ready: Promise.resolve(), release: async () => {} }) },
  };
  const lease = {
    check() {},
    watchTargets(_types, callback) {
      return { ready: Promise.resolve(), release: callback(child) };
    },
  };
  const state = { lease, newId: () => 'worker-id', feed: { skip: (count) => dropped.push(count) } };
  const observer = await openWorkerLog({}, state, { scope, report: ({ event }) => reports.push(event) });
  const frames = [{ frameId: 0, documentId: 'doc', documentLifecycle: 'active', url: origin + '/' }];
  for (let index = 0; index < maxEntries + 3; index++) forward('Runtime.consoleAPICalled', { index });
  frameRead.resolve(frames);
  await setImmediate();
  assert.equal(reports.length, maxEntries);
  assert.equal(readCount, 1);
  assert.deepEqual(dropped, [3]);
  frameRead = Promise.withResolvers();
  forward('Runtime.consoleAPICalled', { index: 'in flight' });
  await observer.close();
  frameRead.resolve(frames);
  forward('Runtime.consoleAPICalled', { index: 'stopped' });
  await setImmediate();
  assert.equal(readCount, 2);
  assert.equal(probes, 1);
  assert.equal(reports.length, maxEntries);
});

test('worker observation reports unavailable coverage when the document or Runtime probe cannot be opened', async () => {
  let frame;
  let visit;
  const origin = 'https://fixture.test';
  const url = origin + '/worker.js';
  let readError = true;
  const scope = {
    tabId: 7,
    getFrames: async () => frame && [frame],
    async readWorker() {
      if (readError) throw new Error('document left');
      return { scriptUrl: url };
    },
  };
  const lease = {
    check() {},
    watchTargets(_types, callback) {
      visit = callback;
      return { ready: Promise.resolve(), release: async () => {} };
    },
  };
  const observer = await openWorkerLog({}, { lease, newId: () => 'worker' }, { scope, report: assert.fail });
  assert.match((await observer.coverage()).reason, /no observable/);
  frame = { frameId: 0, documentId: 'root', documentLifecycle: 'active', url: origin };
  assert.match((await observer.coverage()).reason, /no observable/);
  readError = false;
  const child = {
    info: { targetId: 'test', url },
    listen: () => () => {},
    domains: {
      hold: () => ({ ready: Promise.reject(new Error('Runtime refused')), release: async () => {} }),
    },
  };
  const close = visit(child);
  assert.match((await observer.coverage()).reason, /did not expose/);
  await close();
  await observer.close();
  assert.match((await observer.coverage()).reason, /no observable/);
});

test('a refused worker target watch is cleaned up before the failure is reported', async () => {
  let released = 0;
  const lease = {
    watchTargets: () => ({
      ready: Promise.reject(new Error('target unavailable')),
      async release() {
        released++;
        throw new Error('target already ended');
      },
    }),
  };
  await assert.rejects(openWorkerLog({}, { lease }, { scope: {}, report: assert.fail }), /target unavailable/);
  assert.equal(released, 1);
});

test('one service worker keeps a public identity across observing tab shares until both release it', async () => {
  const origin = 'https://fixture.test';
  const url = origin + '/worker.js';
  const api = {};
  const entries = [];
  let rejectProjection = true;
  const active = new Set();
  const child = {
    info: { targetId: 'shared-worker', url },
    listen(callback) {
      active.add(callback);
      return () => active.delete(callback);
    },
    domains: { hold: () => ({ ready: Promise.resolve(), release: async () => {} }) },
  };
  const lease = {
    check() {},
    watchTargets(_types, callback) {
      return { ready: Promise.resolve(), release: callback(child) };
    },
  };
  const observe = (tabId) =>
    openWorkerLog(
      api,
      { lease, newId: () => 'created-for-' + tabId },
      {
        report: ({ workerId, event }) => {
          if (event.rejected && rejectProjection) throw new Error('The page entry could not be projected');
          entries.push({ tabId, workerId });
        },
        scope: {
          tabId,
          getFrames: async () => [{ frameId: 0, documentId: 'root', documentLifecycle: 'active', url: origin }],
          readWorker: async () => ({ scriptUrl: url }),
        },
      },
    );
  const one = await observe(7);
  const two = await observe(8);
  for (const publish of active) publish('Runtime.consoleAPICalled', { rejected: true });
  await setImmediate();
  rejectProjection = false;
  for (const publish of active) publish('Runtime.consoleAPICalled', {});
  await setImmediate();
  assert.deepEqual(entries, [
    { tabId: 7, workerId: 'created-for-7' },
    { tabId: 8, workerId: 'created-for-7' },
  ]);
  await one.close();
  await two.close();
  assert.equal(active.size, 0);
});
