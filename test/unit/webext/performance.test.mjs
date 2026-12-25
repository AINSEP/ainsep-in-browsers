import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createEvents } from '../../../src/webext/events.js';
import { createWebPerformance } from '../../../src/webext/performance.js';

const origin = 'https://fixture.test';
const root = { tabId: 7, documentId: 'root', origin };

test('web performance observations follow committed documents and preserve finalized pagehide data', async () => {
  const calls = [];
  const api = {
    scripting: {
      async executeScript({ target, func, args }) {
        const [documentId] = target.documentIds;
        const [operation] = args;
        calls.push({ documentId, operation, func: func.name });
        return [
          {
            documentId,
            result: {
              timeOrigin: documentId === 'root' ? 1 : 2,
              supported: [],
              entries: [],
              final: false,
            },
          },
        ];
      },
    },
  };
  const observer = createWebPerformance(api);
  assert.equal((await observer.metrics(root)).timeOrigin, 1);
  const finish = await observer.open(root, 'trace');
  observer.receive(
    { traceId: 'wrong', data: { timeOrigin: 99, supported: [], entries: [] } },
    { frameId: 0, tab: { id: 7 } },
  );
  observer.receive(
    { traceId: 'trace', data: { timeOrigin: 99, supported: [], entries: [] } },
    { frameId: 1, tab: { id: 7 } },
  );
  observer.receive({ traceId: 'trace', data: { timeOrigin: 99, entries: [] } }, { frameId: 0, tab: { id: 7 } });
  observer.receive(
    { traceId: 'trace', data: { timeOrigin: 1, supported: [], entries: [], final: true } },
    { frameId: 0, tab: { id: 7 } },
  );
  observer.navigationCommitted({ tabId: 7, frameId: 1, documentId: 'child', url: origin + '/child' });
  observer.navigationCommitted({ tabId: 7, frameId: 0, documentId: '', url: origin + '/missing' });
  observer.navigationCommitted({ tabId: 7, frameId: 0, documentId: 'next', url: origin + '/next' });
  const result = await finish();
  assert.deepEqual(
    result.map(({ timeOrigin, final }) => [timeOrigin, final]),
    [
      [1, true],
      [2, false],
    ],
  );
  assert.deepEqual(
    calls.map(({ documentId, operation }) => [documentId, operation.action]),
    [
      ['root', 'read'],
      ['root', 'start'],
      ['next', 'start'],
      ['next', 'stop'],
    ],
  );
  observer.navigationCommitted({ tabId: 7, frameId: 0, documentId: 'later', url: origin + '/later' });
  await setImmediate();
  assert.equal(calls.length, 4);
});

test('the shared event router only forwards the extension’s own performance reports', () => {
  let receive;
  const api = {
    runtime: {
      id: 'extension',
      onMessage: {
        addListener: (handler) => {
          receive = handler;
        },
      },
    },
  };
  const entries = [];
  createEvents(api).onPerformance((message, sender) => entries.push({ message, sender }));
  receive({ type: 'ainsep-performance', traceId: 'trace' }, { id: 'foreign' });
  receive({ type: 'ainsep-recorded-step', traceId: 'trace' }, { id: 'extension' });
  receive(undefined, { id: 'extension' });
  const message = { type: 'ainsep-performance', traceId: 'trace', data: { entries: [] } };
  receive(message, { id: 'extension' });
  assert.deepEqual(entries, [{ message: { traceId: 'trace', data: { entries: [] } }, sender: { id: 'extension' } }]);
});

test('performance startup rolls back the document tracker when injection is refused', async () => {
  let attempts = 0;
  const api = {
    scripting: {
      async executeScript() {
        attempts++;
        throw new Error('The page permission changed');
      },
    },
  };
  const observer = createWebPerformance(api);
  await assert.rejects(observer.open(root, 'trace'), /permission changed/);
  observer.navigationCommitted({ tabId: 7, frameId: 0, documentId: 'later', url: origin + '/later' });
  assert.equal(attempts, 1);
});

test('a trace retains its earlier observations if a navigated document refuses injection', async () => {
  const attempted = [];
  const snapshot = { timeOrigin: 1, supported: [], entries: [], final: false };
  const api = {
    scripting: {
      async executeScript({ target, args }) {
        const [documentId] = target.documentIds;
        attempted.push([documentId, args[0].action]);
        if (documentId !== root.documentId) throw new Error('The document has already gone');
        return [{ documentId, result: snapshot }];
      },
    },
  };
  const observer = createWebPerformance(api);
  const finish = await observer.open(root, 'trace');
  observer.navigationCommitted({ tabId: 7, frameId: 0, documentId: 'next', url: origin });
  assert.deepEqual(await finish(), [snapshot]);
  assert.deepEqual(attempted, [
    ['root', 'start'],
    ['next', 'start'],
    ['next', 'stop'],
  ]);
});
