import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskHistory } from '../../../src/core/task-history.js';

function historyFixture(t) {
  let stored = {};
  const storage = {
    get: async () => structuredClone(stored),
    set: t.mock.fn(async (next) => {
      stored = structuredClone(next);
    }),
  };
  let sequence = 0;
  const onChange = t.mock.fn();
  const open = () => createTaskHistory(storage, { newId: () => String(++sequence), now: () => 123, onChange });
  return { storage, onChange, open };
}

test('task history serializes concurrent owners and restores prompts, steps, tabs and outcomes', async (t) => {
  const { open, onChange } = historyFixture(t);
  const history = open();
  assert.deepEqual(await history.list(), []);
  const [one, two] = await Promise.all([
    history.begin({ owner: 'one', prompt: 'First' }),
    history.begin({ owner: 'two', prompt: 'Second' }),
  ]);
  const step = { name: 'browser_open', tabId: 7, outcome: 'completed' };
  const failed = { name: 'browser_list_tabs', outcome: 'failed' };
  assert.equal((await history.list())[0].outcome, 'running');
  await history.finish({
    id: one,
    owner: 'one',
    outcome: 'completed',
    result: 'Saved reply',
    steps: [step, step, failed],
  });
  await assert.rejects(history.finish({ id: one, owner: 'two', outcome: 'completed' }), /no longer running/);
  await assert.rejects(history.finish({ id: two, owner: 'one', outcome: 'invalid' }), /Invalid task outcome/);
  const [interrupted, completed] = await open().list();
  assert.deepEqual(completed, {
    id: one,
    prompt: 'First',
    startedAt: 123,
    finishedAt: 123,
    steps: [step, step, failed],
    tabs: [7],
    outcome: 'completed',
    result: 'Saved reply',
  });
  assert.deepEqual(interrupted, {
    id: two,
    prompt: 'Second',
    startedAt: 123,
    steps: [],
    tabs: [],
    outcome: 'interrupted',
  });
  history.disconnect('one');
  assert.equal((await history.list())[0].outcome, 'running');
  history.disconnect('two');
  assert.equal((await history.list())[0].outcome, 'interrupted');
  assert.equal(onChange.mock.callCount(), 3);
});

test('storage failure leaves the queue usable and an invalid prompt never persists', async (t) => {
  const { open, storage } = historyFixture(t);
  const history = open();
  await assert.rejects(history.begin({ owner: 'panel', prompt: undefined }), /Enter a task prompt/);
  await assert.rejects(history.begin({ owner: 'panel', prompt: ' ' }), /Enter a task prompt/);
  assert.equal(storage.set.mock.callCount(), 0, 'invalid prompts cause no storage writes');
  storage.set.mock.mockImplementationOnce(async () => {
    throw new Error('Quota');
  });
  await assert.rejects(history.begin({ owner: 'panel', prompt: 'First' }), /Quota/);
  const id = await history.begin({ owner: 'panel', prompt: 'Second' });
  await history.finish({ id, owner: 'panel', outcome: 'stopped' });
  assert.deepEqual(
    await open().list(),
    [{ id, prompt: 'Second', startedAt: 123, finishedAt: 123, steps: [], tabs: [], outcome: 'stopped' }],
    'durable history contains only the successfully persisted task',
  );
});

test('finishing an already completed owned task preserves its first result and outcome', async (t) => {
  const { open, storage } = historyFixture(t);
  const history = open();
  const id = await history.begin({ owner: 'panel', prompt: 'Read' });
  await history.finish({ id, owner: 'panel', outcome: 'completed', result: 'First result' });
  const before = await history.list();
  await history.finish({ id, owner: 'panel', outcome: 'stopped' });
  assert.deepEqual(await history.list(), before);
  assert.equal(storage.set.mock.callCount(), 2);
});
