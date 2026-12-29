import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { endianness } from 'node:os';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startCompanion } from '../../../src/companion/companion.mjs';
import { serveMcp } from '../../../src/companion/mcp.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { bridgeVersion, maxMessageBytes } from '../../../src/protocol/tools.js';
import { callWorkUnitMs, defaultPageWaitMs, maxTimerDelayMs } from '../../../src/protocol/limits.js';

async function find(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail('The fixture did not deliver the expected bridge message.');
}

async function fixture(t, browser = 'chrome', { profile, timing = {} } = {}) {
  const directory = await mkdtemp('/tmp/ainsep-mcp-session-');
  const socket = directory + '/test.sock';
  const mcpIn = new PassThrough();
  const mcpOut = new PassThrough();
  const replies = new Map();
  const received = [];
  readMessages(mcpOut, { onError: assert.fail, onMessage(message) {
    received.push(message);
    replies.set(message.id, message);
  } });
  const mcp = serveMcp({ input: mcpIn, output: mcpOut, socket, browser, profile });
  const messages = [];
  const send = (request) => mcpIn.write(encodeMessage(request));
  let instance;
  async function start(version) {
    const input = new PassThrough();
    const output = new PassThrough();
    const reply = (message) => input.write(encodeMessage(message, true));
    readMessages(output, {
      native: true, onError: assert.fail, onMessage(message) {
        messages.push(message);
        if (message.type === 'hello') reply({ type: 'ready', version: version ?? message.version });
      },
    });
    let confirmClosed;
    const closed = new Promise((resolve) => { confirmClosed = resolve; });
    const host = await startCompanion({ input, output, socket, browser, onClose: confirmClosed, ...timing });
    instance = { close: async () => { host.close(); await closed; }, reply, closed, input };
    return instance;
  }
  t.after(async () => {
    mcp.close();
    await instance?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const begin = (id, method, params) => send({ jsonrpc: '2.0', id, method, params });
  const result = (id) => find(() => replies.get(id));
  const request = (id, method, params) => { begin(id, method, params); return result(id); };
  const tool = (id, name, args) => begin(id, 'tools/call', { name, arguments: args });
  return { start, request, tool, result, send, messages, replies, received, socket, mcp, mcpOut };
}

test('MCP reports JSON-RPC errors, advertises its platform tools, and rejects invalid calls before they reach the browser', async (t) => {
  const { request, start, messages, result, send } = await fixture(t, 'firefox');
  await start();
  send(null);
  assert.deepEqual((await result(null)).error, { code: -32600, message: 'Invalid JSON-RPC request.' });
  assert.equal((await request(1, 'tools/list')).error.code, -32002);
  assert.deepEqual((await request(2, 'ping')).result, {});
  const initialized = (await request(3, 'initialize', { protocolVersion: 'unsupported' })).result;
  assert.equal(initialized.protocolVersion, '2025-11-25');
  assert.match(initialized.instructions, /browser_request_tab/);
  assert.match(initialized.instructions, /browser_open/);
  assert.equal((await request(4, 'unknown/method')).error.code, -32601);
  const tools = (await request(5, 'tools/list')).result.tools;
  assert.ok(tools.some(({ name }) => name === 'browser_snapshot'));
  assert.ok(tools.some(({ name }) => name === 'browser_pointer'));
  assert.ok(tools.some(({ name }) => name === 'browser_diagnostics'));
  assert.ok(!tools.some(({ name }) => name === 'browser_dialog'));
  const limits = (name) => tools.find((tool) => tool.name === name)._meta['ainsep/limits'];
  assert.deepEqual(limits('browser_snapshot'), { maxMessageBytes });
  assert.deepEqual(limits('browser_press'), { maxMessageBytes, maxKeys: 1 });
  assert.deepEqual(limits('browser_type'), { maxMessageBytes, text: { maxLength: null } });
  const wait = tools.find(({ name }) => name === 'browser_wait');
  assert.deepEqual(limits(wait.name).timeoutMs, {
    minimum: wait.inputSchema.properties.timeoutMs.minimum, default: defaultPageWaitMs, maximum: null,
  });
  const tabId = 7;
  const ref = '00000000-0000-4000-8000-000000000000:1';
  for (const [id, params, reason] of [
    [6, { name: 'browser_dialog', arguments: { tabId: 7, action: 'watch' } }, /unavailable/],
    [7, { name: 'browser_snapshot', arguments: { unexpected: true } }, /invalid|unexpected|required/i],
    [8, { name: 'browser_press', arguments: { tabId, ref, key: 'Tab', shift: false } }, /^This key or modifier requires native input\.$/],
    [9, { name: 'browser_batch', arguments: { steps: [
      { name: 'browser_hover', arguments: { tabId, ref } },
      { name: 'browser_snapshot', arguments: { tabId: '7' } },
    ] } }, /^Invalid tabId\.$/],
  ]) {
    const reply = (await request(id, 'tools/call', params)).result;
    assert.equal(reply.isError, true);
    assert.match(reply.content[0].text, reason);
  }
  assert.ok(!messages.some(({ type }) => type === 'session-start' || type === 'call'));
});

test('MCP cancellation, disconnect, and recovery never replay pending writes', async (t) => {
  const { start, request, tool, result, send, messages, replies } = await fixture(t);
  const host = await start();
  await request(1, 'initialize', { protocolVersion: '2025-06-18' });
  tool(2, 'browser_list_tabs', {});
  const first = await find(() => messages.find(({ type }) => type === 'call'));
  await request(2, 'tools/call', { name: 'browser_list_tabs' });
  assert.match((await result(2)).result.content[0].text, /Duplicate request ID/);
  replies.delete(2);
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  await find(() => messages.find(({ type, id }) => type === 'cancel' && id === first.id));
  host.reply({ type: 'result', id: first.id, result: { tabs: ['cancelled-call'] } });

  const ref = '00000000-0000-4000-8000-000000000000:1';
  tool(3, 'browser_click', { tabId: 7, ref });
  const write = await find(() => messages.find(({ type, name }) => type === 'call' && name === 'browser_click'));
  // A broken native pipe can close without emitting a readable end.
  host.input.destroy();
  assert.equal(replies.has(2), false);
  const disconnected = (await result(3)).result;
  assert.equal(disconnected.isError, true);
  assert.match(disconnected.content[0].text, /disconnected.*before retrying/i);
  await host.closed;
  const offline = (await request(4, 'tools/call', { name: 'browser_list_tabs' })).result;
  assert.equal(offline.isError, true);
  assert.match(offline.content[0].text, /connect the local companion/);

  const restored = await start();
  tool(5, 'browser_list_tabs', {});
  const read = await find(() => messages.find(({ id, type, name }) => type === 'call' && id !== first.id && name === 'browser_list_tabs'));
  assert.notEqual(read.owner, write.owner);
  restored.reply({ type: 'result', id: read.id, result: { tabs: [] } });
  assert.deepEqual((await result(5)).result.structuredContent, { tabs: [] });
  assert.equal(messages.filter(({ name }) => name === 'browser_click').length, 1);
});

test('a stopped session releases its browser owner after flushing the reply to a half-open peer', async (t) => {
  const { start, messages, socket } = await fixture(t);
  const host = await start();
  const peer = net.createConnection({ path: socket, allowHalfOpen: true });
  t.after(() => peer.destroy());
  const replies = [];
  readMessages(peer, { onError: assert.fail, onMessage: (reply) => replies.push(reply) });
  peer.write(encodeMessage({ type: 'session' }));
  const { owner } = await find(() => messages.find(({ type }) => type === 'session-start'));
  host.reply({ type: 'session-stop', owner });
  assert.deepEqual(await find(() => replies[0]), {
    type: 'unavailable',
    error: 'This browser session was stopped.',
  });
  assert.deepEqual(await find(() => messages.find(({ type }) => type === 'session-end')), {
    type: 'session-end',
    owner,
  });
  assert.equal(peer.writableEnded, false, 'only the server ended its writable side');
});

test('MCP reports invalid request shapes and a named offline connection without replying to cancelled calls', async (t) => {
  const { request, send, tool, received } = await fixture(t, 'chrome', { profile: 'fixture' });
  send({ jsonrpc: '2.0', id: 1, method: null });
  send({ jsonrpc: '2.0', id: true, method: 'ping' });
  await request('init', 'initialize');
  const invalid = { code: -32600, message: 'Invalid JSON-RPC request.' };
  assert.deepEqual(received.slice(0, 2).map(({ id, error }) => ({ id, error })), [
    { id: null, error: invalid }, { id: null, error: invalid },
  ], 'malformed methods and IDs receive JSON-RPC errors with no request ID');

  tool('cancelled', 'browser_list_tabs', {});
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'cancelled' } });
  const { result } = await request('offline', 'tools/call', { name: 'browser_list_tabs' });
  assert.deepEqual(result, {
    isError: true,
    content: [{ type: 'text', text: 'Open the Ainsep side panel and connect the local companion for profile “fixture”.' }],
  }, 'a failed connection identifies the configured alias');
  assert.ok(received.every(({ id }) => id !== 'cancelled'), 'a cancelled call receives no connection error');
});

const ref = '00000000-0000-4000-8000-000000000000:1';
const tabId = 7;

test('MCP progress is opt-in, increases on pending calls, and stops on every terminal path', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { start, request, result, send, received, messages, mcp } = await fixture(t);
  const host = await start();
  await request(1, 'initialize');
  const calls = [
    [2, 'browser_wait', { tabId, query: 'Ready', timeoutMs: 90_000 }, 0],
    [3, 'browser_chat_inbox', { waitMs: 90_000 }, 'inbox'],
    [4, 'browser_list_tabs', {}, undefined],
    [5, 'browser_snapshot', { tabId }, { invalid: true }],
  ];
  for (const [id, name, args, progressToken] of calls) {
    send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, _meta: { progressToken } } });
  }
  const forwarded = () => messages.filter(({ type }) => type === 'call');
  await find(() => forwarded().length === calls.length);
  const progress = () => received.filter(({ method }) => method === 'notifications/progress').map(({ params }) => params);
  assert.deepEqual(progress(), []);
  t.mock.timers.tick(20_000);
  assert.deepEqual(progress().map(({ progressToken, progress }) => [progressToken, progress]), [[0, 1], ['inbox', 1]]);
  t.mock.timers.tick(20_000);
  assert.deepEqual(progress().slice(2).map(({ progressToken, progress }) => [progressToken, progress]), [[0, 2], ['inbox', 2]]);
  host.reply({ type: 'result', id: forwarded()[0].id, result: { conditionMet: true } });
  await result(2);
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
  await find(() => messages.some(({ type }) => type === 'cancel'));
  t.mock.timers.tick(20_000);
  assert.equal(progress().length, 4);

  const params = { name: 'browser_list_tabs', _meta: { progressToken: 'other' } };
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params });
  await find(() => forwarded().length === 5);
  await host.close();
  await result(6);
  t.mock.timers.tick(20_000);
  assert.equal(progress().length, 4);

  await start();
  send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params });
  await find(() => forwarded().length === 6);
  mcp.close();
  t.mock.timers.tick(20_000);
  assert.equal(progress().length, 4);
});

const readStep = { name: 'browser_list_tabs', arguments: {} };
const clickStep = { name: 'browser_click', arguments: { tabId, ref } };
const typeStep = { name: 'browser_type', arguments: { tabId, ref, text: 'fixture' } };
const batchArgs = { steps: [clickStep, typeStep] };
const formArgs = { tabId, fields: [
  { ref, kind: 'text', text: 'fixture' },
  { ref: ref.replace(':1', ':2'), kind: 'check', checked: true },
] };
const batchEntry = { name: clickStep.name, result: { tabId, dispatched: true } };
const formEntry = { field: 1, dispatched: true, observed: 'Text entered.' };
const timeoutDetails = { code: 'TIMEOUT', retryable: false };
const partialError = 'The browser call timed out. Delivery of the in-flight step is uncertain. Inspect the page before retrying.';

function fakeClock() {
  let elapsed = 0;
  const active = new Set();
  const scheduled = [];
  return { active, scheduled, timing: {
    now: () => elapsed,
    setTimeout(run, delayMs) {
      const timer = { run, delayMs, at: elapsed + delayMs };
      active.add(timer);
      scheduled.push(timer);
      return timer;
    },
    clearTimeout: (timer) => active.delete(timer),
  }, advance(ms, runTimers = true) {
    elapsed += ms;
    if (!runTimers) return;
    for (const timer of active) {
      if (timer.at > elapsed) continue;
      active.delete(timer);
      timer.run();
    }
  } };
}

async function timedCall(t, name, { args, browser }) {
  const clock = fakeClock();
  const session = await fixture(t, browser, { timing: clock.timing });
  const host = await session.start();
  await session.request(1, 'initialize');
  session.tool(2, name, args);
  const call = await find(() => session.messages.find(({ type }) => type === 'call'));
  const checkpoint = (entries, overrides) => ({
    type: 'checkpoint', id: call.id, owner: call.owner, progress: entries.length, entries: entries.slice(-1), ...overrides,
  });
  const finish = (result) => host.reply({ type: 'result', id: call.id, result });
  const cancellations = () => session.messages.filter(({ type, id }) => type === 'cancel' && id === call.id);
  return { ...session, host, call, checkpoint, finish, cancellations, clock };
}

function assertStructured(reply, expected) {
  assert.equal(reply.result.isError, undefined);
  assert.deepEqual(reply.result.structuredContent, expected);
  assert.deepEqual(reply.result.content, [{ type: 'text', text: JSON.stringify(expected) }]);
}

function assertTerminal(session, expectedCancels) {
  const { call, cancellations, received, clock } = session;
  assert.deepEqual(cancellations(), expectedCancels ? [{ type: 'cancel', id: call.id, owner: call.owner }] : []);
  assert.deepEqual(received.map(({ id }) => id), [1, 2], 'checkpoints and losing terminal events stay off MCP');
  assert.equal(clock.active.size, 0);
}

test('a two-approval call can finish after 110 seconds and takes its final result before the timer', async (t) => {
  const session = await timedCall(t, 'browser_batch', { args: batchArgs });
  const { host, checkpoint, finish, result, clock } = session;
  assert.equal(clock.scheduled[0].delayMs, 220_000);
  clock.advance(95_000);
  host.reply(checkpoint([batchEntry]));
  clock.advance(95_000);
  const entries = [batchEntry, { name: typeStep.name, result: { tabId, dispatched: true } }];
  host.reply(checkpoint(entries));
  finish({ complete: true, entries });
  assertStructured(await result(2), { complete: true, entries });
  clock.advance(30_000);
  clock.scheduled[0].run(); // Simulate a timer callback that was already queued when the result won.
  assertTerminal(session, false);
});

test('a second-step decline keeps the extension partial result through MCP', async (t) => {
  const { host, checkpoint, finish, result } = await timedCall(t, 'browser_batch', { args: batchArgs });
  host.reply(checkpoint([batchEntry]));
  const declined = { complete: false, entries: [batchEntry], failedTool: typeStep.name,
    error: 'Action declined, cancelled, or timed out.' };
  finish(declined);
  assertStructured(await result(2), declined);
});

for (const resultFirst of [true, false]) {
  test(`the host sends a single terminal frame when the ${resultFirst ? 'result' : 'deadline'} wins`, async (t) => {
    const clock = fakeClock();
    const { start, messages, socket } = await fixture(t, 'chrome', { timing: clock.timing });
    const host = await start();
    const channel = net.createConnection(socket);
    const received = [];
    readMessages(channel, { onError: assert.fail, onMessage: (message) => received.push(message) });
    const write = (id, name, args) => channel.write(encodeMessage({ type: 'call', id, name, args }));
    write('compound', 'browser_batch', batchArgs);
    const call = await find(() => messages.find(({ type }) => type === 'call'));
    host.reply({ type: 'checkpoint', id: call.id, owner: call.owner, progress: 1, entries: [batchEntry] });
    const result = { complete: true, entries: [batchEntry, { name: typeStep.name, result: { dispatched: true } }] };
    const reply = () => host.reply({ type: 'result', id: call.id, result });
    if (resultFirst) reply();
    clock.advance(220_000);
    clock.scheduled[0].run();
    if (!resultFirst) reply();

    // The validation reply is ordered after every frame the host wrote for the compound call.
    write('barrier', 'browser_click', { tabId });
    await find(() => received.find(({ id }) => id === 'barrier'));
    const winner = resultFirst ? result : { complete: false, entries: [batchEntry], status: 'inspect_before_continuing',
      error: partialError, errorDetails: timeoutDetails, failedTool: typeStep.name };
    assert.deepEqual(received, [{ id: 'compound', result: winner }, { id: 'barrier', error: 'Choose one element ref or CSS selector.' }]);
    const cancels = messages.filter(({ type }) => type === 'cancel');
    assert.deepEqual(cancels, resultFirst ? [] : [{ type: 'cancel', id: call.id, owner: call.owner }]);
  });
}

for (const [name, args, entry, failure] of [
  ['browser_batch', batchArgs, batchEntry, { failedTool: typeStep.name }],
  ['browser_fill_form', formArgs, formEntry, { tabId, failedField: 2 }],
]) {
  test(`${name} times out at its original deadline with only the confirmed entry`, async (t) => {
    const session = await timedCall(t, name, { args, browser: 'firefox' });
    const { host, checkpoint, finish, result, clock } = session;
    assert.equal(clock.scheduled[0].delayMs, 220_000);
    clock.advance(219_999);
    host.reply(checkpoint([entry]));
    assert.equal(clock.scheduled.length, 1);
    clock.advance(1);
    const expected = { complete: false, entries: [entry], status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, ...failure };
    assertStructured(await result(2), expected);
    finish({ complete: true, entries: [] });
    host.reply(checkpoint([entry]));
    clock.scheduled[0].run();
    assertTerminal(session, true);
  });
}

for (const [name, args, failure] of [
  ['browser_batch', { steps: [readStep] }, { failedTool: readStep.name }],
  ['browser_batch', { steps: [clickStep, readStep] }, { failedTool: clickStep.name }],
  ['browser_fill_form', { ...formArgs, fields: formArgs.fields.slice(0, 1) }, { tabId, failedField: 1 }],
]) {
  test(`${name} times out before its first completed step with ${JSON.stringify(failure)}`, async (t) => {
    const session = await timedCall(t, name, { args });
    const { finish, result, clock } = session;
    const expected = (args.steps?.length ?? 1) * 110_000;
    assert.equal(clock.scheduled[0].delayMs, expected);
    clock.advance(expected, false);
    finish({ complete: true, entries: [] }); // The result arrived after the deadline, before the timer callback ran.
    assertStructured(await result(2), { complete: false, entries: [], status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, ...failure });
    clock.scheduled[0].run();
    assertTerminal(session, true);
  });
}

test('a non-compound deadline keeps the existing MCP error and ignores checkpoints', async (t) => {
  const session = await timedCall(t, clickStep.name, { args: clickStep.arguments });
  const { host, checkpoint, result, clock } = session;
  host.reply(checkpoint([batchEntry]));
  assert.equal(clock.scheduled[0].delayMs, 110_000);
  clock.advance(110_000);
  assert.deepEqual((await result(2)).result, { isError: true, content: [
    { type: 'text', text: 'The browser call timed out. Inspect the page before retrying an action.' },
  ], structuredContent: timeoutDetails });
  assertTerminal(session, true);
});

test('inbox polls have distinct requested and default wait budgets', async (t) => {
  for (const [args, delay] of [[{}, 15_000], [{ waitMs: 45_000 }, 45_000]]) {
    await t.test(JSON.stringify(args), async (subtest) => {
      const session = await timedCall(subtest, 'browser_chat_inbox', { args });
      assert.equal(session.clock.scheduled[0].delayMs, callWorkUnitMs + delay);
      session.finish({ messages: [] });
      assertStructured(await session.result(2), { messages: [] });
    });
  }
});

test('named MCP clients announce themselves to the native session before polling', async (t) => {
  const session = await fixture(t);
  const host = await session.start();
  const reply = await session.request(1, 'initialize', { clientInfo: { name: ' Fixture agent ' } });
  assert.match(reply.result.instructions, /browser_chat_inbox.*browser_chat_reply/u);
  session.tool(2, 'browser_chat_inbox', { waitMs: 0 });
  const call = await find(() => session.messages.find(({ type }) => type === 'call'));
  const started = session.messages.find(({ type }) => type === 'session-start');
  assert.equal(started.owner, call.owner);
  assert.equal(started.label, 'Fixture agent');
  host.reply({ type: 'result', id: call.id, result: { messages: [] } });
  assertStructured(await session.result(2), { messages: [] });
});

test('long waits and diagnostics extend the native deadline across timer chunks', async (t) => {
  const duration = maxTimerDelayMs + 100;
  for (const [name, args, remaining] of [
    ['browser_wait', { tabId, query: 'Ready', timeoutMs: duration }, callWorkUnitMs + 100],
    ['browser_diagnostics', { tabId, durationMs: duration }, callWorkUnitMs + 100],
    ['browser_wait', { tabId, query: 'Ready' }, callWorkUnitMs],
    ['browser_diagnostics', { tabId }, callWorkUnitMs],
    ['browser_batch', { steps: [
      { name: 'browser_wait', arguments: { tabId, query: 'One', timeoutMs: duration } },
      { name: 'browser_wait', arguments: { tabId, query: 'Two', timeoutMs: 42_000 } },
    ] }, 2 * callWorkUnitMs + 42_100],
  ]) {
    await t.test(name + JSON.stringify(args), async (subtest) => {
      const session = await timedCall(subtest, name, { args });
      const { clock, result, finish } = session;
      if (remaining === callWorkUnitMs) assert.equal(clock.scheduled[0].delayMs, remaining);
      else {
        assert.equal(clock.scheduled[0].delayMs, maxTimerDelayMs);
        clock.advance(maxTimerDelayMs);
        assert.equal(clock.scheduled[1].delayMs, remaining);
      }
      finish({ complete: true });
      assertStructured(await result(2), { complete: true });
      // Simulate the first timer callback already queued when the result arrived.
      clock.scheduled[0].run();
      assertTerminal(session, false);
    });
  }
});

test('the host keeps the latest valid batch prefix and rejects unrelated or invalid checkpoints', async (t) => {
  const steps = [readStep, clickStep, typeStep];
  const { host, checkpoint, result, clock } = await timedCall(t, 'browser_batch', { args: { steps } });
  const readEntry = { name: readStep.name, omitted: true };
  host.reply(checkpoint([readEntry]));
  const longer = [readEntry, { name: clickStep.name, omitted: true, tabId }];
  const next = { name: typeStep.name, result: { dispatched: true } };
  host.reply(checkpoint(longer));
  for (const message of [
    checkpoint([{ name: readStep.name, result: { tabs: [] } }]),
    checkpoint([...longer, next], { owner: 'another-owner' }),
    checkpoint([...longer, next], { id: 'another-call' }),
    checkpoint([], { entries: 'bad entries' }),
    checkpoint([], { progress: 3 }),
    checkpoint([...longer, next], { progress: 4 }),
    checkpoint([...longer, next, next]),
    ...[
      null, { ...next, name: clickStep.name }, { name: typeStep.name, omitted: true, tabId: '7' },
      { name: typeStep.name, omitted: true, other: true }, { name: typeStep.name, omitted: true, tabId, other: true },
      { name: typeStep.name, extra: true, result: {} }, { name: typeStep.name, extra: true },
      ...[null, true, [], { text: '🌲'.repeat(32_768) }].map((result) => ({ name: typeStep.name, result })),
    ].map((entry) => checkpoint([...longer, entry])),
  ]) host.reply(message);
  clock.advance(330_000);
  assertStructured(await result(2), {
    complete: false, entries: longer, status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, failedTool: typeStep.name,
  });
});

test('invalid form checkpoints cannot replace prior receipts', async (t) => {
  const { host, checkpoint, result, clock } = await timedCall(t, 'browser_fill_form', { args: formArgs });
  host.reply(checkpoint([formEntry]));
  for (const second of [
    { field: 3, dispatched: true }, { field: 2, dispatched: 1 }, { field: 2, dispatched: false, observed: 3 },
    { field: 2, dispatched: true, checked: 'yes' }, { field: 2, dispatched: true, submittedText: 'private' },
    { field: 2, dispatched: true, observed: '🌲'.repeat(32_768) },
  ]) host.reply(checkpoint([formEntry, second]));
  const entries = [formEntry, { field: 2, dispatched: false, checked: true }];
  clock.advance(220_000, false);
  host.reply(checkpoint([...entries, { field: 3, dispatched: true }]));
  assert.equal(clock.active.size, 1);
  clock.advance(0);
  assertStructured(await result(2), {
    complete: false, entries: [formEntry], status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, tabId, failedField: 2,
  });
});

test('a checkpoint arriving at the deadline is included in the single partial result', async (t) => {
  const session = await timedCall(t, 'browser_fill_form', { args: formArgs });
  const { host, checkpoint, result, clock } = session;
  const [timer] = clock.scheduled;
  clock.advance(timer.at, false);
  host.reply(checkpoint([formEntry]));
  assertStructured(await result(2), {
    complete: false, entries: [formEntry], status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, tabId, failedField: 2,
  });
  timer.run();
  assertTerminal(session, true);
});

test('a batch keeps eight receipts that use all of its room through the companion deadline', async (t) => {
  const count = 8;
  const { host, checkpoint, result, clock } = await timedCall(t, 'browser_batch', { args: { steps: Array(count).fill(clickStep) } });
  const receipt = { text: '🌲'.repeat(10_237) + 'x' };
  assert.equal(Buffer.byteLength(JSON.stringify(receipt)), 40 * 1024);
  const entries = Array(count).fill({ name: clickStep.name, result: receipt });
  for (const [index, entry] of entries.entries()) {
    const message = checkpoint([entry], { progress: index + 1 });
    assert.ok(encodeMessage(message, true).length <= maxMessageBytes + 4);
    host.reply(message);
  }
  assert.equal(clock.scheduled[0].delayMs, 880_000);
  clock.advance(880_000);
  assertStructured(await result(2), { complete: false, entries, status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails });
});

test('a form deadline after all fields were checkpointed has no failedField', async (t) => {
  const { host, checkpoint, result, clock } = await timedCall(t, 'browser_fill_form', { args: formArgs });
  const entries = [formEntry, { field: 2, dispatched: false, checked: true }];
  host.reply(checkpoint(entries, { entries }));
  clock.advance(220_000);
  assertStructured(await result(2), { complete: false, entries, status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, tabId });
});

test('an oversized native frame follows the existing disconnect path', async (t) => {
  const { host, result, clock } = await timedCall(t, 'browser_batch', { args: batchArgs });
  const header = Buffer.alloc(4);
  if (endianness() === 'LE') header.writeUInt32LE(maxMessageBytes + 1);
  else header.writeUInt32BE(maxMessageBytes + 1);
  host.input.write(header);
  await host.closed;
  assert.equal((await result(2)).result.isError, true);
  assert.match((await result(2)).result.content[0].text, /disconnected/i);
  assert.equal(clock.active.size, 0);
});

test('the host refuses an older extension handshake', async (t) => {
  const { start, messages, request } = await fixture(t);
  const host = await start(1);
  await host.closed;
  assert.deepEqual(messages, [{ type: 'hello', version: bridgeVersion, confirmsReady: true, keychain: process.platform === 'darwin' }]);
  await request(1, 'initialize');
  assert.match((await request(2, 'tools/call', { name: readStep.name })).result.content[0].text, /connect the local companion/);
});

test('a timed-out typed form keeps each validated field outcome', async (t) => {
  const fields = [{ label: 'One', value: 'text' }, { label: 'Two', value: false }, { label: 'Three', value: 10 }];
  const { host, checkpoint, result, clock } = await timedCall(t, 'browser_form_fill', { args: { tabId, fields } });
  const first = { field: 1, dispatched: true, verified: true };
  const second = { field: 2, dispatched: 'unknown', error: 'The tab stopped responding.' };
  const third = { field: 3, dispatched: false, error: 'Manual entry.' };
  const entries = [first, second, third];
  host.reply(checkpoint([first]));
  host.reply(checkpoint([first, second]));
  for (const invalid of [
    { ...third, field: 4 },
    { ...third, error: 'x'.repeat(200_000) },
    { ...third, error: false },
    { ...third, value: 'unexpected' },
    { field: 3, dispatched: 1, error: 'bad dispatch' },
    { field: 3, dispatched: true, verified: 'yes' },
    { field: 3, dispatched: true, verified: true, extra: true },
  ]) host.reply(checkpoint([first, second, invalid]));
  host.reply(checkpoint([...entries, third]));
  host.reply(checkpoint(entries));
  clock.advance(330_000);
  assertStructured(await result(2), { complete: false, entries, status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, tabId });
});

test('a batch timeout can report an attempt that returned an error', async (t) => {
  const { host, checkpoint, result, clock } = await timedCall(t, 'browser_batch', { args: batchArgs });
  const entries = [{ name: clickStep.name, error: 'Element disappeared.' }];
  host.reply(checkpoint([{ ...entries[0], extra: true }]));
  host.reply(checkpoint(entries));
  clock.advance(220_000);
  assertStructured(await result(2), {
    complete: false, entries, status: 'inspect_before_continuing', error: partialError, errorDetails: timeoutDetails, failedTool: typeStep.name,
  });
});

test('a batch timeout keeps classified errors and rejects malformed checkpoint metadata', async (t) => {
  const { host, checkpoint, result, clock } = await timedCall(t, 'browser_batch', { args: batchArgs });
  const errorDetails = { code: 'STALE_REF', retryable: true };
  const entry = { name: clickStep.name, error: 'Element disappeared.', errorDetails };
  host.reply(checkpoint([{ ...entry, errorDetails: { ...errorDetails, retryable: false } }]));
  host.reply(checkpoint([{ ...entry, extra: true }]));
  host.reply(checkpoint([entry]));
  clock.advance(220_000);
  assertStructured(await result(2), {
    complete: false, entries: [entry], status: 'inspect_before_continuing', error: partialError,
    errorDetails: timeoutDetails, failedTool: typeStep.name,
  });
});

test('MCP sends a large result in structured content and keeps the session connected', async (t) => {
  const session = await timedCall(t, 'browser_batch', { args: batchArgs });
  const entries = [{ name: clickStep.name, result: { text: 'x'.repeat(maxMessageBytes / 2) } }];
  session.finish({ complete: true, entries });
  const { result } = await session.result(2);
  assert.deepEqual(result.structuredContent, { complete: true, entries });
  assert.equal(result.content[0].text, 'See structuredContent for the browser result.');
  assert.deepEqual((await session.request(3, 'ping')).result, {});
});

test('MCP reports the size error when a non-compound reply cannot fit its envelope', async (t) => {
  const session = await timedCall(t, 'browser_snapshot', { args: { tabId } });
  const nativeOverhead = Buffer.byteLength(JSON.stringify({ type: 'result', id: session.call.id, result: { text: '' } }));
  session.finish({ text: 'x'.repeat(maxMessageBytes - nativeOverhead) });
  const { result } = await session.result(2);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /exceeds the companion message size limit/);
});

test('an error that fits the native frame still receives a bounded MCP reply on the same connection', async (t) => {
  const { start, request, tool, result, messages, received } = await fixture(t);
  const host = await start();
  await request(1, 'initialize');
  tool(2, 'browser_list_tabs', {});
  const first = await find(() => messages.find(({ type }) => type === 'call'));
  const native = { type: 'result', id: first.id, error: '' };
  native.error = 'x'.repeat(maxMessageBytes - Buffer.byteLength(JSON.stringify(native)));
  assert.equal(encodeMessage(native, true).length - 4, maxMessageBytes);
  host.reply(native);
  assert.deepEqual((await result(2)).result, {
    isError: true,
    content: [{ type: 'text', text: 'The browser result exceeds the companion message size limit.' }],
  });

  tool(3, 'browser_list_tabs', {});
  const next = await find(() => messages.find(({ type, id }) => type === 'call' && id !== first.id));
  host.reply({ type: 'result', id: next.id, result: { tabs: [] } });
  assertStructured(await result(3), { tabs: [] });
  assert.equal(next.owner, first.owner, 'the browser session stays connected');
  assert.equal(received.filter(({ id }) => id === 2).length, 1, 'the failed tool receives one reply');
});

test('the native request envelope reports a size error without dropping the connection', async (t) => {
  const { start, messages, request } = await fixture(t);
  const host = await start();
  await request(1, 'initialize');
  const name = 'browser_keyboard';
  const args = { tabId, text: 'x'.repeat(maxMessageBytes - 140) };
  const reply = await request(2, 'tools/call', { name, arguments: args });
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /browser request exceeds the companion message size limit/);
  assert.ok(!messages.some(({ type }) => type === 'call'));
  const pending = request(3, 'tools/call', { name, arguments: { tabId, text: 'short' } });
  const call = await find(() => messages.find(({ type }) => type === 'call'));
  assert.equal(call.name, name);
  host.reply({ type: 'result', id: call.id, result: { dispatched: true } });
  assertStructured(await pending, { dispatched: true });
});

test('a detached checkbox keeps its unknown state in a timeout checkpoint',async t=>{
 const {host,checkpoint,result,clock}=await timedCall(t,'browser_fill_form',{args:formArgs});
 const entries=[formEntry,{field:2,dispatched:true,checked:null}];
 host.reply(checkpoint(entries,{entries}));
 clock.advance(220_000);
 assert.deepEqual((await result(2)).result.structuredContent.entries,entries);
});

test('MCP delivers validated console events only for its native owner and honors logging level', async (t) => {
  const { start, request, tool, result, messages, received } = await fixture(t);
  const host = await start();
  const initialized = await request(1, 'initialize');
  assert.deepEqual(initialized.result.capabilities.logging, {});
  await request(2, 'logging/setLevel', { level: 'error' });
  assert.equal((await request(3, 'logging/setLevel', { level: 'invalid' })).error.code, -32602);
  tool(4, 'browser_console', { tabId: 7, action: 'subscribe' });
  const call = await find(() => messages.find(({ type }) => type === 'call'));
  const subscriptionId = '12345678-1234-4234-9234-123456789012';
  const generation = '00000000-0000-4000-8000-000000000000';
  const event = { type: 'developer-event', tabId: 7, subscriptionId, generation, sequence: 1, owner: call.owner };
  host.reply({ ...event, owner: 'different-owner', entry: { source: 'page', level: 'error', text: 'wrong' } });
  host.reply({ ...event, sequence: -1, entry: { source: 'page', level: 'error', text: 'wrong' } });
  host.reply({ ...event, entry: { source: 'page', level: 'info', text: 'filtered' } });
  host.reply({ ...event, sequence: 2, entry: { source: 'page', level: 'error', text: 'expected' } });
  host.reply({ ...event, sequence: 3, gap: true, after: 2 });
  host.reply({ type: 'result', id: call.id, result: { subscriptionId } });
  assert.equal((await result(4)).result.structuredContent.subscriptionId, subscriptionId);
  const logs = received.filter(({ method }) => method === 'notifications/message').map(({ params }) => params);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].data.text, 'expected');
  assert.equal(logs[0].data.browser, 'chrome');
  assert.equal(logs[1].data.gap, true);
  assert.equal(logs[1].level, 'error');
  assert.ok(logs.every(({ data }) => data.untrustedPageContent));
});

test('MCP discards a malformed unsolicited event on its socket without dropping the pending tool reply', async (t) => {
  const { request, received, socket, mcp, mcpOut } = await fixture(t);
  readMessages(mcpOut, { onError: assert.fail, onMessage(message) {
    if (message.id === 2) mcp.close();
  } });
  const server = net.createServer((channel) => readMessages(channel, { onError: assert.fail, onMessage(message) {
    if (message.type !== 'call') return;
    const malformed = { type: 'developer-event', tabId: 7, subscriptionId: 'invalid', sequence: 1 };
    const late = {
      ...malformed, sequence: 2, subscriptionId: '12345678-1234-4234-9234-123456789012',
      generation: '00000000-0000-4000-8000-000000000000', entry: { source: 'page', level: 'error', text: 'late' },
    };
    const reply = { type: 'result', id: message.id, result: { tabs: [] } };
    channel.write(Buffer.concat([malformed, reply, late].map((event) => encodeMessage(event))));
  } }));
  await new Promise((ready) => server.listen(socket, ready));
  t.after(() => new Promise((done) => server.close(done)));
  await request(1, 'initialize');
  const response = await request(2, 'tools/call', { name: 'browser_list_tabs', arguments: {} });
  assert.deepEqual(response.result.structuredContent, { tabs: [] });
  assert.equal(received.some(({ method }) => method === 'notifications/message'), false);
});

test('an unnamed MCP client can declare its own approval cards', async (t) => {
  const session = await fixture(t);
  const host = await session.start();
  await session.request(1, 'initialize', {
    capabilities: { experimental: { 'com.ainsep.tool-approvals': { enabled: true } } },
  });
  session.tool(2, 'browser_list_tabs');
  const call = await find(() => session.messages.find(({ type }) => type === 'call'));
  assert.deepEqual(session.messages.find(({ type }) => type === 'session-start'), {
    type: 'session-start', owner: call.owner, label: '', clientApprovals: true,
  });
  host.reply({ type: 'result', id: call.id, result: { tabs: [] } });
  assertStructured(await session.result(2), { tabs: [] });
});
