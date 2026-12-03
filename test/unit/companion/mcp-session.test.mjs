import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startCompanion } from '../../../src/companion/companion.mjs';
import { serveMcp } from '../../../src/companion/mcp.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';

async function find(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail('The fixture did not deliver the expected bridge message.');
}

async function fixture(t, browser = 'chrome') {
  const directory = await mkdtemp('/tmp/ainsep-mcp-session-');
  const socket = directory + '/test.sock';
  const mcpIn = new PassThrough();
  const mcpOut = new PassThrough();
  const replies = new Map();
  readMessages(mcpOut, { onError: assert.fail, onMessage: (message) => replies.set(message.id, message) });
  const mcp = serveMcp({ input: mcpIn, output: mcpOut, socket, browser });
  const messages = [];
  const send = (request) => mcpIn.write(encodeMessage(request));
  let instance;
  async function start() {
    const input = new PassThrough();
    const output = new PassThrough();
    const reply = (message) => input.write(encodeMessage(message, true));
    readMessages(output, {
      native: true, onError: assert.fail, onMessage(message) {
        messages.push(message);
        if (message.type === 'hello') reply({ type: 'ready', version: message.version });
      },
    });
    let confirmClosed;
    const closed = new Promise((resolve) => { confirmClosed = resolve; });
    const host = await startCompanion({ input, output, socket, browser, onClose: confirmClosed });
    instance = { close: async () => { host.close(); await closed; }, reply };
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
  return { start, request, tool, result, send, messages, replies };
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
  assert.equal((await request(4, 'unknown/method')).error.code, -32601);
  const tools = (await request(5, 'tools/list')).result.tools;
  assert.ok(tools.some(({ name }) => name === 'browser_snapshot'));
  assert.ok(!tools.some(({ name }) => name === 'browser_pointer'));
  const tabId = 7;
  const ref = '00000000-0000-4000-8000-000000000000:1';
  for (const [id, params, reason] of [
    [6, { name: 'browser_pdf', arguments: { tabId: 7 } }, /unavailable/],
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
  assert.match((await result(2)).result.content[0].text, /duplicate request ID/);
  replies.delete(2);
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  await find(() => messages.find(({ type, id }) => type === 'cancel' && id === first.id));
  host.reply({ type: 'result', id: first.id, result: { tabs: ['cancelled-call'] } });

  const ref = '00000000-0000-4000-8000-000000000000:1';
  tool(3, 'browser_click', { tabId: 7, ref });
  const write = await find(() => messages.find(({ type, name }) => type === 'call' && name === 'browser_click'));
  await host.close();
  assert.equal(replies.has(2), false);
  const disconnected = (await result(3)).result;
  assert.equal(disconnected.isError, true);
  assert.match(disconnected.content[0].text, /disconnected.*before retrying/i);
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
