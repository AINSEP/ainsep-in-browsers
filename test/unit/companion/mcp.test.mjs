import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay, setImmediate as settle } from 'node:timers/promises';
import { serveMcp } from '../../../src/companion/mcp.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { maxMessageBytes } from '../../../src/protocol/tools.js';
import { FakeSocket } from '../../fixtures/companion-sockets.mjs';

const offline = 'Open the Ainsep side panel and connect the local companion.';
const disconnected = 'Ainsep disconnected. Inspect the tab before retrying an action.';

function toolError(text) {
  return { isError: true, content: [{ type: 'text', text }] };
}

// An error about the browser is sent after a look for a version difference, which reads the file system.
async function answer(replies, id) {
  for (let turn = 0; turn < 1000 && !replies.has(id); turn++) await delay(1);
  return replies.get(id)?.result;
}

function fixture(t) {
  const input = new PassThrough();
  const output = new PassThrough();
  const channels = [];
  const replies = new Map();
  t.mock.method(net, 'createConnection', (socket) => {
    assert.equal(socket, '/unused.sock', 'MCP opens the configured socket endpoint');
    const channel = new FakeSocket();
    channels.push(channel);
    return channel;
  });
  const mcp = serveMcp({ input, output, socket: '/unused.sock' });
  t.after(() => mcp.close());
  // A test that emits an output error on purpose allows it here, because this reader shares the stream.
  let outputErrorExpected = false;
  readMessages(output, {
    onMessage: ({ id, ...reply }) => replies.set(id, reply),
    onError: (error) => {
      if (!outputErrorExpected) assert.fail(error.message);
    },
  });
  const expectOutputError = () => {
    outputErrorExpected = true;
  };
  const send = (message) => input.write(encodeMessage({ jsonrpc: '2.0', ...message }));
  const tool = (id) => send({ id, method: 'tools/call', params: { name: 'browser_list_tabs' } });
  send({ id: 'init', method: 'initialize', params: { clientInfo: {} } });
  return { input, output, channels, mcp, replies, send, tool, expectOutputError };
}

test('MCP shares a connection attempt and sends an unavailable error to every call on that channel', async (t) => {
  const { tool, channels, replies } = fixture(t);
  tool(1);
  tool(2);
  assert.equal(channels.length, 1, 'the pending calls share the connection attempt');
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  assert.equal(channel.sent.length, 2, 'the calls are sent after connect');

  tool(3);
  channel.receive({ type: 'unavailable', error: 'The browser has too many sessions.' });
  assert.equal(replies.has(3), false, 'a call still waiting to be written is skipped');
  for (const id of [1, 2]) {
    assert.deepEqual(
      await answer(replies, id),
      toolError('The browser has too many sessions.'),
      'the unavailability reply retires each call assigned to the channel',
    );
  }
  assert.ok(channel.destroyed);
  tool(4);
  assert.equal(channels.length, 2);
  channel.destroy();
  await settle();
  assert.deepEqual(await answer(replies, 3), toolError(offline), 'the unwritten call detects the closed socket');
  assert.equal(channel.sent.length, 2, 'the late call is never written');
});

test('MCP ignores a matching call ID before the call is assigned to the channel', async (t) => {
  const uuid = t.mock.method(crypto, 'randomUUID', () => 'fixture-call');
  syncBuiltinESMExports();
  try {
    const { tool, channels, replies } = fixture(t);
    tool(1);
    const [channel] = channels;
    channel.emit('connect');
    await settle();
    channel.receive({ id: 'fixture-call', result: { tabs: [] } });
    assert.deepEqual(replies.get(1)?.result.structuredContent, { tabs: [] }, 'the first call completes');

    tool(2);
    channel.receive({ id: 'fixture-call', result: { tabs: ['stale'] } });
    assert.equal(replies.has(2), false, 'the reply cannot complete a call that has not been assigned');
    await settle();
    channel.receive({ id: 'fixture-call', result: { tabs: ['current'] } });
    assert.deepEqual(
      replies.get(2)?.result.structuredContent,
      { tabs: ['current'] },
      'the reply after assignment completes the second call',
    );
  } finally {
    uuid.mock.restore();
    syncBuiltinESMExports();
  }
});

test('MCP accepts every pending call and cancels a request before it reaches the socket', async (t) => {
  const { tool, send, channels, replies } = fixture(t);
  for (let id = 1; id <= 13; id++) tool(id);
  tool(13);
  assert.deepEqual(
    replies.get(13)?.result,
    toolError('Duplicate request ID.'),
    'a repeated request ID is refused before connect',
  );
  send({ method: 'notifications/initialized' });
  send({ method: 'notifications/cancelled' });
  send({ method: 'notifications/cancelled', params: { requestId: 1 } });
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  assert.equal(channel.sent.length, 12, 'the cancelled request is not sent');
  assert.equal(
    channel.sent.every(({ type }) => type === 'call'),
    true,
    'a request cancelled before assignment sends neither its call nor a cancel frame',
  );
  assert.equal(replies.has(1), false, 'the cancelled request has no JSON-RPC reply');
});

test('MCP returns images separately and leaves metadata in structured content', async (t) => {
  const { tool, channels, replies } = fixture(t);
  tool(1);
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  channel.receive(null);
  channel.receive({ id: 'unknown', result: { ignored: true } });
  assert.equal(replies.size, 1, 'frames without a matching call do not produce replies');
  const jpeg = { mimeType: 'image/jpeg', data: '/9j/' };
  for (const [id, image] of [
    [1, jpeg],
    [2, { ...jpeg, mimeType: 'image/png' }],
    [3, { ...jpeg, data: 42 }],
    [4, null],
    [5, { ...jpeg, mimeType: 'text/plain' }],
    [6, { data: jpeg.data }],
    [7, { ...jpeg, mimeType: 'image/webp' }],
  ]) {
    if (id > 1) {
      tool(id);
      await settle();
    }
    const { id: call } = channel.sent.at(-1);
    const metadata = { tabId: 7 };
    channel.receive({ id: call, result: { ...metadata, image } });
    const content = [{ type: 'text', text: JSON.stringify(metadata) }];
    if ([1, 2, 7].includes(id)) content.push({ type: 'image', ...image });
    assert.deepEqual(
      replies.get(id)?.result,
      { structuredContent: metadata, content },
      'only an image MIME type with string data becomes an MCP image',
    );
  }
});

test('MCP keeps base64 artifact pages in text content and leaves only metadata in structured content', async (t) => {
  const { tool, channels, replies } = fixture(t);
  tool(1);
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  const { id } = channel.sent.at(-1);
  const metadata = { encoding: 'base64', mimeType: 'image/png', offset: 0, nextOffset: 1000 };
  channel.receive({ id, result: { ...metadata, imageData: 'AAAB' } });
  assert.deepEqual(replies.get(1)?.result, {
    structuredContent: metadata,
    content: [{ type: 'text', text: JSON.stringify({ ...metadata, text: 'AAAB' }) }],
  });
});

test('MCP destroys a channel after a decoding error and reports the lost in-flight call', async (t) => {
  const { tool, channels, replies } = fixture(t);
  tool(1);
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  channel.emit('data', Buffer.from('\n'));
  await settle();
  assert.equal(channel.destroyed, true, 'a malformed frame destroys the channel');
  assert.deepEqual(await answer(replies, 1), toolError(disconnected), 'the call reports the disconnected channel');
});

test('MCP does not write when its just-connected socket has already been destroyed', async (t) => {
  const { tool, channels, replies } = fixture(t);
  tool(1);
  const [channel] = channels;
  channel.emit('connect');
  channel.destroy();
  await settle();
  assert.deepEqual(channel.sent, [], 'no frame is written to the destroyed connection');
  assert.deepEqual(await answer(replies, 1), toolError(offline), 'the caller gets the connection failure');
});

function holdVersionLookup(t) {
  const lookup = Promise.withResolvers();
  const lstat = t.mock.method(fs, 'lstat', (file) => {
    if (file === '/bridge.sock') return lookup.promise;
    return Promise.reject(Object.assign(new Error('No version note or socket directory'), { code: 'ENOENT' }));
  });
  syncBuiltinESMExports();
  t.after(() => {
    lstat.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    async entered() {
      await settle();
      assert.deepEqual(
        lstat.mock.calls.map(({ arguments: args }) => args),
        [['/bridge.sock']],
      );
    },
    async finish() {
      lookup.resolve({ isSocket: () => false });
      // All filesystem calls are stubbed, so the explanation finishes by the next turn.
      await settle();
    },
  };
}

test('MCP drops a browser error that is still being explained at shutdown', async (t) => {
  const { tool, channels, mcp, replies } = fixture(t);
  const lookup = holdVersionLookup(t);
  tool(1);
  channels[0].destroy();
  await lookup.entered();
  assert.equal(replies.has(1), false, 'the error is still waiting for its explanation');
  mcp.close();
  await lookup.finish();
  assert.equal(replies.has(1), false, 'a completed explanation cannot send a reply after shutdown');
});

for (const outcome of ['connection failure', 'browser error', 'disconnect']) {
  test(`MCP cancels the pending explanation of a ${outcome}`, async (t) => {
    const { tool, channels, send, replies } = fixture(t);
    const lookup = holdVersionLookup(t);
    tool(1);
    const [channel] = channels;
    if (outcome !== 'connection failure') {
      channel.emit('connect');
      await settle();
    }
    if (outcome === 'browser error') channel.receive({ id: channel.sent[0].id, error: 'Fixture browser error.' });
    else channel.destroy();
    await lookup.entered();
    assert.equal(replies.has(1), false, 'the explanation is still pending');
    send({ method: 'notifications/cancelled', params: { requestId: 1 } });
    await lookup.finish();
    assert.equal(replies.has(1), false, 'a cancelled request receives no error reply');
    assert.equal(
      channel.sent.some(({ type }) => type === 'cancel'),
      false,
      'the browser call already ended',
    );
  });
}

test('MCP destroys a socket that opens after shutdown and suppresses connection failures', async (t) => {
  const { tool, channels, mcp, replies } = fixture(t);
  tool(1);
  mcp.close();
  const [channel] = channels;
  assert.ok(channel.destroyed);
  channel.emit('connect');
  await settle();
  assert.equal(channel.destroyed, true, 'a late connection is destroyed');
  assert.deepEqual(channel.sent, [], 'the stopped session sends no late requests');
  assert.equal(replies.has(1), false, 'shutdown clears an already pending call');

  tool(2);
  assert.equal(channels.length, 1, 'late input never opens another channel');
  await settle();
  assert.equal(replies.has(2), false, 'connection errors from late input are also silent after shutdown');
});

for (const event of ['input end', 'input close', 'output error', 'output close']) {
  test(`MCP shuts down on ${event}`, async (t) => {
    const { input, output, tool, channels, replies, expectOutputError } = fixture(t);
    tool(1);
    const [channel] = channels;
    channel.emit('connect');
    await settle();
    tool(2);
    if (event === 'input end') input.emit('end');
    else if (event === 'input close') input.destroy();
    else if (event === 'output close') output.destroy();
    else {
      expectOutputError();
      output.emit('error', new Error('output closed'));
    }
    await settle();
    assert.equal(channel.destroyed, true, 'stream shutdown destroys the established connection');
    assert.equal(replies.has(1), false, 'the transmitted pending call receives no error after shutdown');
    assert.equal(replies.has(2), false, 'a call waiting to write is also silent after shutdown');
    assert.equal(channel.sent.length, 1, 'shutdown wins before the second call writes');
  });
}

test('an MCP tool error keeps the request ID when only a compact JSON-RPC error fits', async (t) => {
  const { tool, channels, replies } = fixture(t);
  const request = { jsonrpc: '2.0', id: '', method: 'tools/call', params: { name: 'browser_list_tabs' } };
  const id = 'x'.repeat(maxMessageBytes - Buffer.byteLength(JSON.stringify(request)));
  tool(id);
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  channel.receive({ id: channel.sent[0].id, error: 'The fixture browser returned this error for its test call.' });
  await answer(replies, id);
  assert.deepEqual(replies.get(id)?.error, {
    code: -32603,
    message: 'Reply too large.',
  });
  assert.equal(replies.has(null), false);
});

test('MCP reports an internal dispatch failure only for requests with an ID on a live session', async (t) => {
  const { input, output, mcp, replies, send } = fixture(t);
  const write = output.write.bind(output);
  const mock = t.mock.method(output, 'write', write).mock;
  const failNextWrite = () => {
    mock.mockImplementationOnce(() => {
      throw new Error('write failed');
    });
  };
  failNextWrite();
  send({ id: 1, method: 'ping' });
  await settle();
  assert.deepEqual(
    replies.get(1)?.error,
    { code: -32603, message: 'Ainsep could not process the request.' },
    'a failed request receives the JSON-RPC internal error',
  );
  failNextWrite();
  send({ method: null });
  failNextWrite();
  input.write(encodeMessage(null));
  await settle();
  assert.equal(replies.has(null), false, 'a failed dispatch without an ID has no fallback reply');

  failNextWrite();
  send({ id: 2, method: 'ping' });
  mcp.close();
  await settle();
  assert.equal(replies.has(2), false, 'a failed dispatch after shutdown has no fallback reply');
});

test('MCP closes the active channel on malformed input', async (t) => {
  const { input, tool, channels, replies } = fixture(t);
  tool(1);
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  input.write(Buffer.from('\n'));
  await settle();
  assert.equal(channel.destroyed, true, 'the invalid request frame closes the connection');
  assert.equal(replies.has(1), false, 'malformed input clears pending results');
});

test('MCP reports a parse error and reads the next request in the same chunk', async (t) => {
  const { input, replies } = fixture(t);
  input.write(Buffer.concat([Buffer.from('{"jsonrpc":\n'), encodeMessage({ jsonrpc: '2.0', id: 1, method: 'ping' })]));
  assert.equal(replies.get(null)?.error?.code, -32700, 'malformed JSON gets the standard parse error');
  assert.deepEqual(replies.get(1)?.result, {}, 'the next complete frame still gets a response');
});

test('MCP rejects a request with invalid UTF-8 without closing the session', (t) => {
  const { input, replies, send } = fixture(t);
  input.write(
    Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":"'), Buffer.from([0xff]), Buffer.from('","method":"ping"}\n')]),
  );
  assert.equal(replies.get(null)?.error?.code, -32700);
  assert.equal(replies.has('�'), false, 'invalid bytes must not change the request ID');
  send({ id: 1, method: 'ping' });
  assert.deepEqual(replies.get(1)?.result, {});
});

test('cancelling during version diagnostics suppresses the pending tool error', async (t) => {
  const { channels, replies, send, tool } = fixture(t);
  tool(1);
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  channel.receive({ id: channel.sent[0].id, error: 'The browser refused the call.' });
  send({ method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(await answer(replies, 1), undefined, 'the cancelled request sends no delayed error');
});

test('legacy MCP preserves text and reports oversized results and empty errors', async (t) => {
  const { send, tool, channels, replies } = fixture(t);
  send({ id: 'legacy', method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  for (const id of [1, 2, 3, 4]) tool(id);
  const [channel] = channels;
  channel.emit('connect');
  await settle();
  const text = 'a'.repeat(160000);
  channel.receive({ id: channel.sent[0].id, result: { text } });
  assert.deepEqual(replies.get(1).result, { content: [{ type: 'text', text: JSON.stringify({ text }) }] });
  channel.receive({ id: channel.sent[1].id, error: '' });
  assert.deepEqual(await answer(replies, 2), toolError(''));
  channel.receive({ id: channel.sent[2].id });
  assert.equal(replies.get(3).result.content[0].text, '{}');
  channel.receive({ id: channel.sent[3].id, result: { text: '"'.repeat(300_000) } });
  assert.equal((await answer(replies, 4)).isError, true);
});

test('oversized error IDs fall back to null and shutdown suppresses queued input', async (t) => {
  const { send, replies, input, mcp } = fixture(t);
  // The request still fits one 1 MiB message, and its error reply does not.
  send({ id: 'x'.repeat(1024 * 1024 - 64), method: 'unknown' });
  assert.equal(replies.get(null).error.code, -32601);
  mcp.close();
  input.emit('data', Buffer.from('{\n'));
  input.emit('data', encodeMessage({ jsonrpc: '2.0', id: 5, method: 'ping' }));
  assert.ok(!replies.has(5));
  assert.equal(replies.get(null).error.code, -32601, 'shutdown also suppresses parse errors');
});

test('routing calls respect cancellation and duplicate IDs', async (t) => {
  const { send, replies } = fixture(t);
  const list = (id) => send({ method: 'tools/call', id, params: { name: 'list_connected_browsers' } });
  list(1);
  list(1);
  list(2);
  for (const requestId of [1, 2]) send({ method: 'notifications/cancelled', params: { requestId } });
  await settle();
  assert.match(replies.get(1).result.content[0].text, /Duplicate/);
  assert.ok(!replies.has(2));
});
