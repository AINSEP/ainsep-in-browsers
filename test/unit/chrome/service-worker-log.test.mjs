import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
  const api = {
    scripting: {
      async executeScript() {
        return [{ documentId: 'root', result: { scriptUrl: controller } }];
      },
    },
  };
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
