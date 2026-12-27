import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAgentChat } from '../../../src/core/agent-chat.js';
import { createSidebarTasks } from '../../../src/core/sidebar-tasks.js';
import { createTaskHistory } from '../../../src/core/task-history.js';
import { capabilityProfile } from '../../../src/protocol/capabilities.js';

const model = { provider: 'openai', endpoint: 'https://fixture.test/model', model: 'fixture' };
const input = { windowId: 7, owner: 'panel:fixture', prompt: 'Read the fixture' };
const alarm = { name: 'ainsep.sidebar.tasks' };
const key = 'ainsepSidebarTasks';
const grant = { grants: [{ tabId: 9 }], paused: false };

function reply(content, tool_calls) {
  return Response.json({ choices: [{ message: { content, tool_calls } }] });
}

function tool(name, input = {}) {
  return { id: name, function: { name, arguments: JSON.stringify(input) } };
}

function area(t, initial = {}) {
  const values = structuredClone(initial);
  return {
    values,
    get: t.mock.fn(async (name) => structuredClone({ [name]: values[name] })),
    set: t.mock.fn(async (items) => Object.assign(values, structuredClone(items))),
  };
}

function fixture(t, initial) {
  const storage = { local: area(t), session: area(t, initial) };
  const saved = { config: { id: 'key-1', ...model } };
  const modelKeys = {
    resolve: t.mock.fn(async () => {
      if (!saved.config) throw new Error('Choose a saved API key.');
      return saved.config;
    }),
  };
  const alarms = { create: t.mock.fn(async () => {}), clear: t.mock.fn(async () => {}) };
  const controller = {
    connect: t.mock.fn(),
    sidebarCheckpoint: t.mock.fn(() => grant),
    restoreSidebar: t.mock.fn(async () => {}),
    waitForTask: t.mock.fn(async () => {}),
    call: t.mock.fn(async () => ({ tabId: 9 })),
  };
  let id = 0;
  const onIdle = t.mock.fn();
  function open(fetcher) {
    const history = createTaskHistory(storage.local, { newId: () => 'task-' + ++id, onChange() {} });
    const ports = { storage, alarms, capabilities: capabilityProfile('chrome') };
    const tasks = createSidebarTasks(ports, { controller, fetcher, history, modelKeys, notify() {}, onIdle });
    return { tasks, history };
  }
  return { storage, saved, modelKeys, alarms, controller, onIdle, open };
}

test('background chat owns the task, records receipts and resumes a follow-up with prior messages', async (t) => {
  const { open, controller, storage, saved, alarms, onIdle } = fixture(t);
  saved.config = { ...saved.config, effort: 'high' };
  const modelReply = Promise.withResolvers();
  const fetch = t.mock.fn(async () => reply('Follow-up result'));
  fetch.mock.mockImplementationOnce(() => modelReply.promise);
  fetch.mock.mockImplementationOnce(async () => reply('First result'), 1);
  const { tasks, history } = open(fetch);
  assert.equal(tasks.checkpoint(), undefined);
  await tasks.restore();
  assert.equal(alarms.clear.mock.callCount(), 1);
  assert.equal(tasks.state(7), undefined);
  await tasks.start(input);
  assert.equal(tasks.owner(7), input.owner);
  assert.equal(tasks.hasOwner(input.owner), true);
  assert.equal(tasks.hasOwner('another panel'), false);
  assert.equal(tasks.state(7).running, true);
  assert.deepEqual(tasks.state(7).messages, [{ role: 'user', text: input.prompt }]);
  assert.deepEqual(alarms.create.mock.calls[0].arguments, [alarm.name, { delayInMinutes: 1, periodInMinutes: 1 }]);
  await assert.rejects(tasks.start(input), /already has a running task/);
  await tasks.onAlarm(alarm);
  await tasks.onAlarm({ name: 'unrelated' });
  assert.equal(fetch.mock.callCount(), 1, 'an alarm never starts a second copy of an active run');
  await tasks.checkpoint();
  const writes = storage.session.set.mock.callCount();
  await tasks.checkpoint();
  assert.equal(storage.session.set.mock.callCount(), writes);
  assert.deepEqual(storage.session.values[key][7].grant, grant);

  controller.call.mock.mockImplementationOnce(async () => {
    throw new Error('Tool failed');
  });
  await tasks.append(7, { role: 'assistant', agent: 'Other agent', text: 'A separate reply' });
  await tasks.append(7, { role: 'step', agent: 'Other agent', text: 'A separate step' });
  modelReply.resolve(
    reply('Looking up the fixture', [tool('browser_snapshot', { tabId: 9 }), tool('browser_list_tabs')]),
  );
  await setImmediate();
  assert.deepEqual(tasks.state(7), {
    running: false,
    tool: undefined,
    messages: [
      { role: 'user', text: input.prompt },
      { role: 'assistant', agent: 'Other agent', text: 'A separate reply' },
      { role: 'step', agent: 'Other agent', text: 'A separate step' },
      { role: 'assistant', text: 'Looking up the fixture' },
      { role: 'assistant', text: 'First result' },
    ],
  });
  const [first] = await history.list();
  assert.equal(first.result, 'Looking up the fixture\n\nFirst result');
  assert.deepEqual(first.tabs, [9]);
  assert.deepEqual(first.steps, [
    { name: 'browser_snapshot', tabId: 9, outcome: 'failed' },
    { name: 'browser_list_tabs', tabId: 9, outcome: 'completed' },
  ]);
  assert.equal(onIdle.mock.calls[0].arguments[0], input.owner);
  assert.equal(tasks.hasOwner(input.owner), false);
  assert.equal(tasks.checkpoint(), undefined);
  await tasks.onAlarm(alarm);
  assert.equal(alarms.clear.mock.callCount(), 2);

  await tasks.start({ ...input, prompt: 'Follow-up' });
  await setImmediate();
  const request = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
  assert.equal(request.reasoning_effort, 'high');
  assert.equal(request.messages.at(-2).content, 'First result');
  assert.equal(request.messages.at(-1).content, 'Follow-up');
  await tasks.clear(7);
  assert.equal(tasks.state(7), undefined);
  assert.equal((await history.list()).length, 2, 'clear preserves task history');
});

test('a new background resumes at the stored tool and reports unknown dispatch without replay', async (t) => {
  const { open, controller, storage, alarms } = fixture(t);
  const suspended = Promise.withResolvers();
  controller.call.mock.mockImplementationOnce(() => suspended.promise);
  const fetch = t.mock.fn(async () =>
    reply('Checking', [tool('browser_click', { tabId: 9, selector: 'button' }), tool('browser_list_tabs')]),
  );
  const old = open(fetch);
  await old.tasks.restore();
  await old.tasks.start(input);
  await setImmediate();
  const checkpoint = storage.session.values[key][7].run.cursor;
  assert.equal(checkpoint.pending, true);
  assert.equal(checkpoint.results.length, 0);
  assert.equal(controller.call.mock.callCount(), 1);
  const resumed = open(async (_url, request) => {
    const { messages } = JSON.parse(request.body);
    const unknown = JSON.parse(messages.at(-2).content);
    assert.equal(unknown.dispatched, 'unknown');
    return reply('Recovered');
  });
  await resumed.tasks.ready;
  assert.deepEqual(controller.restoreSidebar.mock.calls[0].arguments, [input.owner, grant]);
  assert.equal(alarms.create.mock.callCount(), 1);
  await resumed.tasks.onAlarm(alarm);
  await setImmediate();
  assert.equal(controller.call.mock.callCount(), 2);
  assert.equal(controller.call.mock.calls[1].arguments[1], 'browser_list_tabs');
  assert.equal(fetch.mock.callCount(), 1);
  const [record] = await resumed.history.list();
  assert.equal(record.outcome, 'completed');
  assert.deepEqual(
    record.steps.map(({ outcome }) => outcome),
    ['unknown', 'completed'],
  );
  assert.equal(resumed.tasks.state(7).messages.at(-1).text, 'Recovered');
});

test('Stop and Clear abort the background work and preserve its outcome', async (t) => {
  const { open } = fixture(t);
  const { tasks, history } = open(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  );
  await tasks.restore();
  assert.equal(tasks.runningCount(), 0);
  const starting = tasks.start(input);
  assert.equal(tasks.runningCount(), 1);
  await starting;
  assert.equal(tasks.runningCount(), 1);
  await setImmediate();
  tasks.stop();
  await setImmediate();
  assert.equal((await history.list())[0].outcome, 'stopped');
  assert.equal(tasks.runningCount(), 0);
  assert.equal(tasks.state(7).messages.at(-1).role, 'user', 'a user stop is not an error toast');
  await tasks.start(input);
  await setImmediate();
  await tasks.clear(7);
  assert.equal(tasks.state(7), undefined);
  assert.equal((await history.list())[0].outcome, 'stopped');
});

test('missing model or a failed task checkpoint never dispatches model work', async (t) => {
  const { open, storage, saved } = fixture(t);
  saved.config = undefined;
  const fetch = t.mock.fn(async () => reply('Unexpected'));
  const { tasks, history } = open(fetch);
  await tasks.restore();
  await assert.rejects(tasks.start(input), /Choose a saved API key/);
  saved.config = { id: 'key-1', ...model };
  storage.session.set.mock.mockImplementationOnce(async () => {
    throw new Error('Storage full');
  });
  await assert.rejects(tasks.start(input), /Storage full/);
  assert.equal(tasks.state(7).running, false);
  assert.equal((await history.list())[0].outcome, 'failed');
  assert.equal(fetch.mock.callCount(), 0);
});

function pendingModel(_url, { signal }) {
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

test('a model change during suspension fails the old task without sending its history to the new endpoint', async (t) => {
  const { open, saved } = fixture(t);
  const original = open(pendingModel);
  t.after(() => original.tasks.stop());
  await original.tasks.restore();
  await original.tasks.start(input);
  saved.config = { ...saved.config, endpoint: 'https://another.test/model' };
  const fetch = t.mock.fn(async () => reply('Unexpected'));
  const resumed = open(fetch);
  await resumed.tasks.restore();
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await resumed.history.list())[0].result, 'The model settings changed. Start a new task.');
});

test('a task uses the picked key, and another model starts without the earlier provider history', async (t) => {
  const { open, saved, modelKeys } = fixture(t);
  const sent = [];
  const { tasks } = open(async (_url, { body }) => {
    sent.push(JSON.parse(body).messages.map(({ content }) => content));
    return reply('Answer');
  });
  await tasks.restore();
  const ask = async (prompt, keyId) => {
    await tasks.start({ ...input, prompt, keyId });
    await setImmediate();
  };
  await ask('First', 'key-1');
  await ask('Second');
  saved.config = { ...saved.config, id: 'key-2', model: 'other' };
  await ask('Third', 'key-2');
  assert.deepEqual(
    modelKeys.resolve.mock.calls.map(({ arguments: [id] }) => id),
    ['key-1', 'key-1', undefined, 'key-1', 'key-2', 'key-2'],
  );
  assert.ok(sent[1].includes('First'));
  assert.deepEqual(sent[2].slice(1), ['Third']);
  assert.equal(tasks.state(7).messages.length, 6, 'the visible transcript keeps every message');
});

test('restoration reconciles a terminal history write and retries unfinished finalization', async (t) => {
  const { open, storage, controller } = fixture(t);
  const rollback = open(pendingModel);
  t.after(() => rollback.tasks.stop());
  await rollback.tasks.restore();
  await assert.rejects(rollback.tasks.start({ ...input, prompt: '' }), /Enter a task prompt/);
  await rollback.tasks.start(input);
  const { run } = storage.session.values[key][7];
  run.final = { outcome: 'completed', result: 'Already answered' };

  const fetch = t.mock.fn(async () => reply('Unexpected'));
  storage.local.set.mock.mockImplementationOnce(async () => {
    throw new Error('Temporarily unavailable');
  });
  const resumed = open(fetch);
  await resumed.tasks.restore();
  await setImmediate();
  assert.equal((await resumed.history.list())[0].outcome, 'running');
  await resumed.tasks.onAlarm(alarm);
  await setImmediate();
  assert.equal((await resumed.history.list())[0].result, 'Already answered');
  assert.equal(fetch.mock.callCount(), 0);

  storage.session.values[key][7].run = run;
  const reopened = open(fetch);
  await reopened.tasks.restore();
  assert.equal(reopened.tasks.state(7).running, false);
  assert.equal(storage.session.values[key][7].run, undefined);
  assert.equal(controller.restoreSidebar.mock.callCount(), 1, 'a finalized task does not restore tab grants');
});

test('restoration shows a finished transcript without starting a new run', async (t) => {
  const messages = [{ role: 'assistant', text: 'Finished reply' }];
  const { open, controller } = fixture(t, { ainsepSidebarTasks: { 7: { messages, history: [] } } });
  const fetch = t.mock.fn();
  const { tasks } = open(fetch);
  await tasks.restore();
  assert.deepEqual(tasks.state(7).messages, messages);
  assert.equal(tasks.runningCount(), 0);
  assert.equal(controller.connect.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0, 'restoring a finished transcript sends no model requests');
});

test('Stop during startup cancels the reserved task before dispatch and alarms do not pick it up early', async (t) => {
  const { open, saved, modelKeys } = fixture(t);
  const config = Promise.withResolvers();
  const fetch = t.mock.fn(async () => reply('Not expected'));
  const { tasks, history } = open(fetch);
  await tasks.restore();
  modelKeys.resolve.mock.mockImplementationOnce(() => config.promise);
  const begun = tasks.start(input);
  await assert.rejects(tasks.start(input), /already has a running task/);
  assert.equal(tasks.owner(7), input.owner);
  assert.equal(tasks.hasOwner(input.owner), true);
  await tasks.onAlarm(alarm);
  tasks.stop();
  config.resolve(saved.config);
  await begun;
  await setImmediate();
  assert.equal((await history.list())[0].outcome, 'stopped');
  assert.equal(fetch.mock.callCount(), 0);
});

test('Clear also settles a startup that fails before creating a run', async (t) => {
  const { open, modelKeys } = fixture(t);
  const { tasks } = open();
  await tasks.restore();
  const config = Promise.withResolvers();
  modelKeys.resolve.mock.mockImplementationOnce(() => config.promise);
  const started = tasks.start(input);
  const failed = assert.rejects(started, /Storage unavailable/);
  const cleared = tasks.clear(7);
  config.reject(new Error('Storage unavailable'));
  await Promise.all([failed, cleared]);
  assert.equal(tasks.owner(7), undefined);
  assert.equal(tasks.state(7), undefined);
});

test('steps appear during the run and history storage failure cannot interrupt a completed tool', async (t) => {
  const { open, storage, controller } = fixture(t);
  const waiting = Promise.withResolvers();
  const fetch = t.mock.fn(async () => reply('Finished'));
  fetch.mock.mockImplementationOnce(async () =>
    reply('Running', [tool('browser_snapshot', { tabId: 9 }), tool('browser_list_tabs')]),
  );
  controller.call.mock.mockImplementationOnce(() => waiting.promise, 1);
  const { tasks, history } = open(fetch);
  await tasks.restore();
  await tasks.start(input);
  await setImmediate();
  const [running] = await history.list();
  assert.equal(running.outcome, 'running');
  assert.deepEqual(running.steps, [{ name: 'browser_snapshot', tabId: 9, outcome: 'completed' }]);
  storage.local.set.mock.mockImplementationOnce(async () => {
    throw new Error('Temporary storage failure');
  });
  waiting.resolve({ tabs: [] });
  await setImmediate();
  const [finished] = await history.list();
  assert.equal(finished.outcome, 'completed');
  assert.equal(finished.steps.length, 2);
  assert.equal(controller.call.mock.callCount(), 2);
});

test('a history write failure stops the running indicator and retries the terminal record without rerunning the model', async (t) => {
  const { open, storage } = fixture(t);
  const response = Promise.withResolvers();
  const fetch = t.mock.fn(() => response.promise);
  const { tasks, history } = open(fetch);
  await tasks.restore();
  await tasks.start(input);
  storage.local.set.mock.mockImplementationOnce(async () => {
    throw new Error('History is temporarily unavailable');
  });
  response.resolve(reply('Finished once'));
  await setImmediate();
  assert.equal(tasks.state(7).running, false);
  assert.equal(tasks.runningCount(), 0);
  await tasks.onAlarm(alarm);
  await setImmediate();
  assert.equal((await history.list())[0].result, 'Finished once');
  assert.equal(fetch.mock.callCount(), 1);
});

test('a failed final session write is retried without reopening the task or duplicating the reply', async (t) => {
  const { open, storage, onIdle } = fixture(t);
  const response = Promise.withResolvers();
  const fetch = t.mock.fn(() => response.promise);
  const { tasks, history } = open(fetch);
  await tasks.restore();
  const other = { role: 'user', text: 'Another window' };
  await tasks.append(8, other);
  await tasks.start(input);
  const write = storage.session.set;
  let failed = false;
  storage.session.set = async (items) => {
    if (!items[key][7]?.run && !failed) {
      failed = true;
      throw new Error('Terminal session write failed');
    }
    await write(items);
  };
  response.resolve(reply('Finished once'));
  await setImmediate();
  assert.equal(failed, true);
  assert.equal(tasks.state(7).running, false);
  await tasks.onAlarm(alarm);
  await setImmediate();
  assert.equal(storage.session.values[key][7].run, undefined);
  assert.equal(storage.session.values[key][7].messages.filter(({ role }) => role === 'assistant').length, 1);
  assert.deepEqual(storage.session.values[key][8].messages, [other]);
  assert.equal((await history.list())[0].result, 'Finished once');
  assert.equal(onIdle.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test('an append rejected by storage leaves no reply to duplicate when retried', async (t) => {
  const { open, storage } = fixture(t);
  const { tasks } = open();
  const entry = { role: 'assistant', agent: 'Fixture agent', text: 'Just once' };
  const saved = Promise.withResolvers();
  storage.session.set.mock.mockImplementationOnce(() => saved.promise);
  const append = tasks.append(7, entry);
  const rejected = assert.rejects(append, /Storage unavailable/);
  const concurrent = tasks.append(7, { ...entry, text: 'Concurrent reply' });
  saved.reject(new Error('Storage unavailable'));
  await Promise.all([rejected, concurrent]);
  await tasks.append(7, entry);
  const expected = [{ ...entry, text: 'Concurrent reply' }, entry];
  assert.deepEqual(tasks.state(7).messages, expected);
  assert.deepEqual(storage.session.values[key][7].messages, expected);
});

test('a failed initial session read can be retried by the same background', async (t) => {
  const { open, storage } = fixture(t);
  storage.session.get.mock.mockImplementationOnce(async () => {
    throw new Error('session unavailable');
  });
  const { tasks } = open();
  await assert.rejects(tasks.ready, /session unavailable/);
  await tasks.restore();
  assert.equal(storage.session.get.mock.callCount(), 2);
});

test('a live model sees its screenshots and the next run sees the trimmed history', async (t) => {
  const { open, storage, controller } = fixture(t);
  controller.call.mock.mockImplementation(async () => ({
    // Three images exceed one window's model history budget, while two fit.
    image: { mimeType: 'image/png', data: 'fixture'.repeat(200_000) },
  }));
  const bodies = [];
  const responses = [
    reply(
      null,
      Array.from({ length: 3 }, () => tool('browser_screenshot', { tabId: 9 })),
    ),
    reply('Done'),
    reply('Follow-up done'),
  ];
  const { tasks } = open(async (_url, { body }) => {
    bodies.push(JSON.parse(body).messages);
    return responses.shift();
  });
  await tasks.restore();
  await tasks.start(input);
  await setImmediate();
  await tasks.start({ ...input, prompt: 'Follow-up' });
  await setImmediate();
  const images = (messages) =>
    messages.flatMap(({ content }) =>
      Array.isArray(content) ? content.filter(({ type }) => type === 'image_url') : [],
    );
  assert.equal(images(bodies[1]).length, 3, 'the checkpoint does not edit the running model conversation');
  assert.equal(images(bodies[2]).length, 2, 'the idle model history retains the two newest pictures');
  assert.equal(images(storage.session.values[key][7].history).length, 2);
});

test('live and saved transcripts drop old turns without shifting the current run reply', async (t) => {
  const { open, storage } = fixture(t);
  const modelReply = Promise.withResolvers();
  const { tasks, history } = open(() => modelReply.promise);
  const old = { role: 'user', text: 'Older turn' };
  // Non-ASCII text reaches the serialized byte budget sooner than its character count suggests.
  const large = '界'.repeat(280_000);
  await tasks.append(7, old);
  await tasks.append(7, { role: 'assistant', text: large });
  await tasks.start(input);
  const agentReply = { role: 'assistant', agent: 'Fixture agent', text: large };
  await tasks.append(7, agentReply);
  assert.deepEqual(tasks.state(7).messages, [{ role: 'user', text: input.prompt }, agentReply]);
  assert.equal(storage.session.values[key][7].run.firstReply, 1);
  modelReply.resolve(reply('Current result'));
  await setImmediate();
  assert.equal((await history.list())[0].result, 'Current result');
  assert.deepEqual(tasks.state(7).messages, storage.session.values[key][7].messages);
});

test('a compacted transcript still delivers every waiting user prompt and accepts agent replies', async (t) => {
  const { open, storage } = fixture(t);
  const { tasks } = open();
  const browser = { activeTab: async () => ({ id: 9, windowId: 7, url: 'https://fixture.test/' }) };
  let id = 0;
  const chat = createAgentChat({ browser }, { tasks, newId: () => String(++id) });
  const native = { status: 'Connected' };
  const prompts = ['a', 'b', 'c'].map((letter) => letter.repeat(360_000));
  for (const prompt of prompts) await chat.send({ windowId: 7, prompt }, native);
  assert.equal(tasks.state(7).messages.length, 2, 'the oldest transcript entry is outside the display budget');
  const call = (name, input) =>
    chat.call({
      name,
      input,
      owner: 'agent:fixture',
      agent: 'Fixture agent',
      signal: new AbortController().signal,
    });
  const received = [];
  for (;;) {
    const { messages } = await call('browser_chat_inbox', { waitMs: 0 });
    if (!messages.length) break;
    received.push(...messages);
  }
  assert.deepEqual(
    received.map(({ text }) => text),
    prompts,
  );
  await call('browser_chat_reply', { messageId: received[0].id, text: 'First answer' });
  assert.equal(tasks.state(7).messages.at(-1).text, 'First answer');
  assert.deepEqual(tasks.state(7).messages, storage.session.values[key][7].messages);
});

test('restoring an oversized transcript persists the compacted copy immediately', async (t) => {
  const old = { role: 'assistant', text: '界'.repeat(340_000) };
  const newest = { role: 'assistant', text: 'Kept' };
  const { open, storage } = fixture(t, { [key]: { 7: { messages: [old, newest], history: [] } } });
  const { tasks } = open();
  await tasks.restore();
  assert.deepEqual(tasks.state(7).messages, [newest]);
  assert.deepEqual(storage.session.values[key][7].messages, [newest]);
});

async function holdTerminalWrite(t) {
  const { open, storage, onIdle } = fixture(t);
  const response = Promise.withResolvers();
  const writing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const fetch = t.mock.fn(async () => reply('Follow-up result'));
  fetch.mock.mockImplementationOnce(() => response.promise);
  const { tasks, history } = open(fetch);
  await tasks.restore();
  await tasks.start(input);
  storage.local.set.mock.mockImplementationOnce(async (items) => {
    writing.resolve();
    await release.promise;
    Object.assign(storage.local.values, structuredClone(items));
  });
  response.resolve(reply('Finished once'));
  await writing.promise;
  assert.equal(tasks.state(7).running, false);
  return { tasks, history, fetch, onIdle, release };
}

test('a follow-up submitted after the reply waits for the previous terminal write', async (t) => {
  const { tasks, history, fetch, onIdle, release } = await holdTerminalWrite(t);
  const follow = tasks.start({ ...input, prompt: 'Continue the task' });
  try {
    const waiting = await Promise.race([
      follow.then(
        () => 'started',
        (error) => error.message,
      ),
      setImmediate('waiting'),
    ]);
    assert.equal(waiting, 'waiting');
    assert.equal(fetch.mock.callCount(), 1);
  } finally {
    release.resolve();
  }
  await follow;
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(onIdle.mock.callCount(), 1);
  assert.equal(tasks.state(7).messages.at(-1).text, 'Follow-up result');
  assert.deepEqual((await history.list()).map(({ result }) => result).sort(), ['Finished once', 'Follow-up result']);
});

test('Stop prevents a follow-up waiting for a terminal write from reaching the model', async (t) => {
  const { tasks, history, fetch, release } = await holdTerminalWrite(t);
  const follow = tasks.start({ ...input, prompt: 'A follow-up to stop' });
  tasks.stop();
  release.resolve();
  await assert.rejects(follow, { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal((await history.list())[0].result, 'Finished once');
});

test('a run that changes its own model finishes on the one it started with, even after a suspension', async (t) => {
  const { open, saved } = fixture(t);
  const original = open(pendingModel);
  t.after(() => original.tasks.stop());
  await original.tasks.restore();
  assert.equal(original.tasks.keyId(input.owner), undefined);
  await original.tasks.start(input);
  assert.equal(original.tasks.keyId(input.owner), 'key-1');
  saved.config = { ...saved.config, model: 'changed', effort: 'max' };
  const fetch = t.mock.fn(async () => reply('Done'));
  const resumed = open(fetch);
  await resumed.tasks.restore();
  await setImmediate();
  const request = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.equal(request.model, model.model);
  assert.equal(request.reasoning_effort, undefined);
  assert.equal((await resumed.history.list())[0].result, 'Done');
});
