import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentChat } from '../../../src/core/agent-chat.js';
import { maxTimerDelayMs } from '../../../src/protocol/limits.js';

function fixture(t) {
  const timers = new Map();
  const append = t.mock.fn(async () => {});
  const tabs = new Map([[3, { id: 7, url: 'https://fixture.test/active?token=private#top' }]]);
  let next = 0;
  const chat = createAgentChat(
    { browser: { activeTab: async (windowId) => tabs.get(windowId) } },
    {
      tasks: { append },
      newId: () => String(++next),
      setTimeout(fn, delay) {
        const id = Symbol('timer');
        timers.set(id, {
          delay,
          fn() {
            timers.delete(id);
            fn();
          },
        });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
    },
  );
  const run = (name, input, client = {}) =>
    chat.call({
      name,
      input,
      owner: 'agent:one',
      agent: 'Fixture agent',
      signal: new AbortController().signal,
      ...client,
    });
  return {
    ...chat,
    append,
    timers,
    tabs,
    prompt: (prompt, windowId = 3) => chat.send({ windowId, prompt }, { status: 'Connected' }),
    inbox: (input = { waitMs: 0 }, client) => run('browser_chat_inbox', input, client),
    reply: (input, client) => run('browser_chat_reply', input, client),
  };
}

test('sidebar chat delivers queued prompts once and records replies in their originating windows', async (t) => {
  const f = fixture(t);
  const running = f.inbox({ waitMs: 5000 });
  const abort = new AbortController();
  const competing = f.inbox({ waitMs: 5000 }, { owner: 'agent:two', signal: abort.signal });
  assert.equal(f.timers.size, 2);
  assert.deepEqual(await f.prompt('Hello'), { id: '1' });
  assert.deepEqual(await running, {
    messages: [{ id: '1', text: 'Hello', tabId: 7, url: 'https://fixture.test/active?token=[redacted]#top' }],
  });
  assert.equal(f.timers.size, 1, 'the other client can keep waiting for a different message');
  abort.abort();
  await assert.rejects(competing, { name: 'AbortError' });
  assert.equal(f.timers.size, 0);
  await assert.rejects(f.reply({ messageId: '1', text: 'Not mine' }, { owner: 'agent:two' }), /no longer available/u);
  assert.deepEqual(await f.reply({ messageId: '1', text: 'Yes' }), { posted: true });
  assert.deepEqual(await f.reply({ text: 'More' }), { posted: true });
  assert.deepEqual(await f.inbox(), { messages: [] });
  assert.deepEqual(
    f.append.mock.calls.map((call) => call.arguments),
    [
      [3, { role: 'user', text: 'Hello' }],
      [3, { role: 'assistant', text: 'Yes', agent: 'Fixture agent' }],
      [3, { role: 'assistant', text: 'More', agent: 'Fixture agent' }],
    ],
  );
});

test('polls can time out, be cancelled, or be woken by Stop', async (t) => {
  const f = fixture(t);
  const byDefault = f.inbox({});
  assert.equal([...f.timers.values()][0].delay, 15_000);
  [...f.timers.values()][0].fn();
  assert.deepEqual(await byDefault, { messages: [] });
  const expires = f.inbox({ waitMs: maxTimerDelayMs + 1 });
  const [first] = f.timers.values();
  assert.equal(first.delay, maxTimerDelayMs);
  first.fn();
  const last = [...f.timers.values()].at(-1);
  assert.equal(last.delay, 1);
  last.fn();
  assert.deepEqual(await expires, { messages: [] });

  const abort = new AbortController();
  const cancelled = f.inbox({ waitMs: 2000 }, { signal: abort.signal });
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(f.inbox({}, { signal: abort.signal }), { name: 'AbortError' });
  const waiting = f.inbox({ waitMs: 2000 });
  f.stop();
  assert.deepEqual(await waiting, { messages: [] });
  assert.equal(f.timers.size, 0, 'timeout, abort, and Stop leave no pending polls');
});

test('clear, disconnect and Stop retire their message routes without delivering cleared prompts', async (t) => {
  const f = fixture(t);
  await assert.rejects(
    f.send({ windowId: 3, prompt: 'Offline' }, { status: 'Disconnected' }),
    /Connect the companion/u,
  );
  await f.prompt('Clear me', 3);
  await f.prompt('Keep me', 4);
  f.clear(3);
  assert.deepEqual(await f.inbox({ waitMs: 500 }), {
    messages: [{ id: '2', text: 'Keep me', url: null, tabId: null }],
  });
  f.disconnect('agent:two');
  await f.reply({ text: 'Still routes to window 4' });
  assert.equal(f.append.mock.calls.at(-1).arguments[0], 4);
  f.disconnect('agent:one');
  await assert.rejects(f.reply({ text: 'No window' }), /No browser window/u);
  f.tabs.set(undefined, { windowId: 6 });
  await f.reply({ text: 'Active window' });
  assert.equal(f.append.mock.calls.at(-1).arguments[0], 6);
  f.tabs.set(3, { id: 7, url: 'about:blank' });
  await f.prompt('Stop me');
  f.stop();
  assert.deepEqual(await f.inbox(), { messages: [] });
});

test('large inboxes preserve messages that do not fit the existing wire frame', async (t) => {
  const f = fixture(t);
  const text = '×'.repeat(300_000);
  await f.prompt(`First ${text}`);
  await f.prompt(`Second ${text}`);
  const reply = (id, prefix) => ({
    messages: [{ id, text: `${prefix} ${text}`, tabId: 7, url: 'https://fixture.test/active?token=[redacted]#top' }],
  });
  assert.deepEqual(await f.inbox(), reply('1', 'First'));
  assert.deepEqual(await f.inbox(), reply('2', 'Second'));
  assert.deepEqual(await f.inbox(), { messages: [] });
});

test('a new chat cancels only that window’s send and Stop cancels a send before delivery', async (t) => {
  const f = fixture(t);
  const persisted = Promise.withResolvers();
  f.append.mock.mockImplementationOnce(() => persisted.promise);
  const stopped = f.prompt('In storage', 3);
  await Promise.resolve();
  assert.equal(f.append.mock.callCount(), 1);
  f.stop();
  persisted.resolve();
  await assert.rejects(stopped, /cancelled/u);
  assert.deepEqual(await f.inbox(), { messages: [] });

  const old = f.prompt('Clear this', 3);
  const other = f.prompt('Keep this', 4);
  f.clear(3);
  await assert.rejects(old, /cancelled/u);
  await other;
  assert.deepEqual(
    (await f.inbox()).messages.map(({ text }) => text),
    ['Keep this'],
  );
});

test('a message too long for one reply arrives in parts for the agent that received its start', async (t) => {
  const f = fixture(t);
  const first = f.inbox({ waitMs: 5000 });
  // Astral characters show that a part never ends inside a surrogate pair.
  const text = `a${'🙂'.repeat(600_000)}`;
  await f.prompt(text);
  await f.prompt('Next');
  const parts = (await first).messages;
  const other = await f.inbox({ waitMs: 0 }, { owner: 'agent:two' });
  assert.deepEqual(
    other.messages.map((message) => message.text),
    ['Next'],
    'later parts stay with the first reader',
  );
  assert.deepEqual(await f.reply({ messageId: '1', text: 'Reading' }), { posted: true });
  while (parts.at(-1).moreText) parts.push(...(await f.inbox()).messages);
  assert.equal(parts.map((message) => message.text).join(''), text);
  assert.ok(parts.every((message) => message.id === '1' && message.text.isWellFormed()));
  assert.deepEqual(
    parts.map(({ part }) => part),
    parts.map((_, index) => index + 1),
  );
  assert.ok(parts.length > 2);
  assert.deepEqual(await f.reply({ messageId: '1', text: 'Read it all' }), { posted: true });
});

test('an address too long to travel beside the text is left out of a sidebar message', async (t) => {
  const f = fixture(t);
  f.tabs.set(3, { id: 7, url: `https://fixture.test/${'a'.repeat(1_200_000)}` });
  await f.prompt('Where am I?');
  assert.deepEqual(await f.inbox(), { messages: [{ id: '1', text: 'Where am I?', tabId: 7, url: null }] });
});

test('an addressed reply retires its delivered message after persistence and keeps the latest window route', async (t) => {
  const f = fixture(t);
  await f.prompt('What did you find?');
  await f.inbox();
  const reply = { messageId: '1', text: 'A result' };
  f.append.mock.mockImplementationOnce(async () => {
    throw new Error('Transcript storage unavailable');
  });
  await assert.rejects(f.reply(reply), /Transcript storage unavailable/);
  assert.deepEqual(await f.reply(reply), { posted: true });
  await assert.rejects(f.reply(reply), /no longer available/);
  assert.deepEqual(await f.reply({ text: 'A follow-up' }), { posted: true });
  assert.equal(f.append.mock.calls.at(-1).arguments[0], 3);
});

test('clearing the latest chat window preserves the earlier delivered route', async (t) => {
  const f = fixture(t);
  await f.prompt('Earlier request', 3);
  await f.prompt('Later request', 4);
  const { messages } = await f.inbox();
  assert.deepEqual(
    messages.map(({ id, text }) => [id, text]),
    [
      ['1', 'Earlier request'],
      ['2', 'Later request'],
    ],
  );
  f.clear(4);
  await assert.rejects(f.reply({ messageId: '2', text: 'The cleared request' }), /no longer available/u);
  const text = 'Reply to the earlier request';
  assert.deepEqual(await f.reply({ text }), { posted: true });
  assert.deepEqual(
    f.append.mock.calls.slice(2).map(({ arguments: args }) => args),
    [[3, { role: 'assistant', text, agent: 'Fixture agent' }]],
  );
});

test('cancelling a poll as a prompt arrives does not lose the prompt', async (t) => {
  const f = fixture(t);
  const abort = new AbortController();
  const waiting = f.inbox({ waitMs: 5000 }, { signal: abort.signal });
  const delivery = waiting.catch((error) => {
    assert.equal(error.name, 'AbortError');
    return f.inbox();
  });
  const appended = Promise.withResolvers();
  f.append.mock.mockImplementationOnce(() => appended.promise);
  const sent = f.prompt('Prompt arriving during cancellation');
  await Promise.resolve();
  void appended.promise.then(() => abort.abort());
  appended.resolve();
  await sent;
  assert.deepEqual(
    (await delivery).messages.map(({ id }) => id),
    ['1'],
  );
  assert.deepEqual(await f.inbox(), { messages: [] });
});

test('a failed unaddressed follow-up cannot release a pending addressed reply', async (t) => {
  const f = fixture(t);
  await f.prompt('A request');
  await f.inbox();
  const writing = Promise.withResolvers();
  f.append.mock.mockImplementationOnce(() => writing.promise);
  const pending = f.reply({ messageId: '1', text: 'Addressed response' });
  f.append.mock.mockImplementationOnce(async () => {
    throw new Error('Could not save follow-up');
  });
  await assert.rejects(f.reply({ text: 'Unaddressed follow-up' }), /Could not save follow-up/);
  try {
    await assert.rejects(f.reply({ messageId: '1', text: 'Duplicate response' }), /no longer available/);
  } finally {
    writing.resolve();
    await pending;
  }
});

test('clear during a reply does not acknowledge a cancelled delivery', async (t) => {
  const f = fixture(t);
  await f.prompt('Request');
  await f.inbox();
  const write = Promise.withResolvers();
  f.append.mock.mockImplementationOnce(() => write.promise);
  const result = f.reply({ messageId: '1', text: 'Response' });
  f.clear(3);
  write.resolve();
  await assert.rejects(result, /cancelled/);
});

test('page messages are claimed only by their recipient and replies keep window routing', async (t) => {
  const f = fixture(t);
  const owner = 'agent:two';
  const abort = new AbortController();
  const unrelated = f.inbox({ waitMs: 5000 }, { signal: abort.signal });
  const target = f.inbox({ waitMs: 5000 }, { owner });
  const content = {
    kind: 'element',
    frameId: 3,
    tabId: 7,
    text: 'Download report',
    element: { role: 'button' },
    url: 'https://fixture.test/',
  };
  const { id } = f.sendPage(owner, { ...content, windowId: 3 });
  assert.deepEqual(await target, { messages: [{ ...content, id, untrustedPageContent: true }] });
  abort.abort();
  await assert.rejects(unrelated, { name: 'AbortError' });
  assert.deepEqual(await f.reply({ messageId: id, text: 'Got it' }, { owner }), { posted: true });
  assert.equal(f.append.mock.calls.at(-1).arguments[0], 3);
  f.sendPage(owner, { ...content, windowId: 3 });
  f.disconnect(owner);
  assert.deepEqual(await f.inbox({ waitMs: 0 }, { owner }), { messages: [] });
  const long = 'x'.repeat(1_200_000);
  const sent = f.sendPage(owner, { ...content, text: long, windowId: 3 });
  const [start] = (await f.inbox({ waitMs: 0 }, { owner })).messages;
  const [end] = (await f.inbox({ waitMs: 0 }, { owner })).messages;
  assert.deepEqual([start.id, start.part, start.moreText, end.id, end.part], [sent.id, 1, true, sent.id, 2]);
  assert.equal(end.moreText, undefined);
  assert.equal(start.text + end.text, long);
});
