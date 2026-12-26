import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverBrowsers } from '../../../src/companion/browser-discovery.mjs';
import { startCompanion } from '../../../src/companion/companion.mjs';
import { serveMcp } from '../../../src/companion/mcp.mjs';
import { socketPath } from '../../../src/companion/registration/socket-path.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { bridgeVersion } from '../../../src/protocol/tools.js';

async function connectedBrowsers(dir) {
  return (await discoverBrowsers(dir)).browsers;
}

async function directory(t) {
  const dir = await mkdtemp('/tmp/ainsep-discovery-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function host(t, socketDirectory, { browser, profile, ready = true }) {
  const input = new PassThrough();
  const output = new PassThrough();
  const seen = [];
  const reply = (message) => input.write(encodeMessage(message, true));
  readMessages(output, {
    native: true,
    onError: assert.fail,
    onMessage(message) {
      seen.push(message);
      if (message.type === 'hello' && ready) reply({ type: 'ready', version: bridgeVersion });
      if (message.type === 'call') reply({ type: 'result', id: message.id, result: { browser, owner: message.owner } });
    },
  });
  const closed = Promise.withResolvers();
  const endpoint = await startCompanion({ input, output, browser, profile, socketDirectory, onClose: closed.resolve });
  const close = async () => {
    endpoint.close();
    await closed.promise;
  };
  t.after(close);
  return { seen, close };
}

async function socketServer(t, socket, listener) {
  const channels = new Set();
  const server = net.createServer((channel) => {
    channels.add(channel);
    channel.once('close', () => channels.delete(channel));
    listener(channel);
  });
  server.listen(socket);
  await once(server, 'listening');
  await chmod(socket, 0o600);
  t.after(() => {
    for (const channel of channels) channel.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
}

test('discovery reports only ready, private, live companion sockets without starting sessions', async (t) => {
  const dir = await directory(t);
  assert.deepEqual(await connectedBrowsers(join(dir, 'missing')), []);
  const link = join(dir, 'link');
  await symlink(dir, link);
  await assert.rejects(connectedBrowsers(link), /owned by you and private/);
  const openDir = join(dir, 'public');
  await mkdir(openDir);
  await chmod(openDir, 0o755);
  await assert.rejects(connectedBrowsers(openDir), /owned by you and private/);

  const longDirectory = join(dir, 'x'.repeat(90));
  await mkdir(longDirectory, { mode: 0o700 });
  await writeFile(join(longDirectory, 'bridge-looks_like_an_alias.sock'), '');
  assert.deepEqual(await connectedBrowsers(longDirectory), [], 'ignore names that cannot fit in a Unix socket address');

  const chrome = await host(t, dir, { browser: 'chrome' });
  const firefox = await host(t, dir, { browser: 'firefox', profile: 'work' });
  await host(t, dir, { browser: 'chromium', ready: false });
  await host(t, dir, { browser: 'chrome-for-testing', profile: 'unprivate' });
  await chmod(socketPath('unprivate', dir, 'chrome-for-testing'), 0o666);
  const wrong = socketPath('wrong', dir);
  await socketServer(t, wrong, (channel) =>
    channel.end(encodeMessage({ type: 'presence', version: bridgeVersion - 1, ready: true })),
  );
  const noisy = socketPath('noisy', dir);
  await socketServer(t, noisy, (channel) => {
    channel.on('error', () => {});
    channel.end('not a message\n');
  });
  const silent = socketPath('silent', dir);
  await socketServer(t, silent, (channel) => channel.resume());
  await writeFile(join(dir, 'bridge-.sock'), '');
  await writeFile(join(dir, 'bridge-Invalid.sock'), '');
  await writeFile(join(dir, 'firefox-bridge-fake.sock'), '');
  await writeFile(join(dir, 'some-doc.txt'), '');
  assert.deepEqual(await connectedBrowsers(dir), [
    { browser: 'chrome', profile: '' },
    { browser: 'firefox', profile: 'work' },
  ]);
  for (const seen of [chrome.seen, firefox.seen]) {
    assert.ok(seen.length > 0, 'each discovered bridge exchanged messages');
  }
  assert.ok([...chrome.seen, ...firefox.seen].every(({ type }) => type !== 'session-start'));
});

function startMcp(t, socketDirectory, socket) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  const mcp = serveMcp({ input, output, socketDirectory, socket, browser: 'chrome' });
  t.after(mcp.close);
  readMessages(output, { onError: assert.fail, onMessage: (message) => replies.push(message) });
  async function request(id, method, params) {
    input.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
    // Allow the real Unix socket and both test bridge streams to exchange messages.
    for (let attempt = 0; attempt < 100; attempt++) {
      const reply = replies.find((message) => message.id === id);
      if (reply) return reply.result;
      await delay(10);
    }
    assert.fail(`No response to ${method}`);
  }
  return {
    input,
    request,
    replies,
    tool: (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args }),
  };
}

test('one MCP session switches engines and preserves each browser connection and capability catalog', async (t) => {
  const dir = await directory(t);
  await host(t, dir, { browser: 'chrome' });
  await host(t, dir, { browser: 'firefox', profile: 'work' });
  const { request, tool, replies } = startMcp(t, dir);
  const initialize = await request(1, 'initialize');
  assert.deepEqual(initialize.capabilities, { logging: {}, tools: { listChanged: true } });

  const listed = await tool(2, 'list_connected_browsers');
  assert.deepEqual(listed.structuredContent, {
    browsers: [
      { browser: 'chrome', profile: '' },
      { browser: 'firefox', profile: 'work' },
    ],
    selected: { browser: 'chrome', profile: '' },
  });
  const chrome = (await tool(3, 'browser_list_tabs')).structuredContent;
  assert.equal(chrome.browser, 'chrome');
  const rejected = await tool(4, 'select_browser', { browser: 'firefox', profile: 'absent' });
  assert.match(rejected.content[0].text, /not connected/);
  const selected = await tool(5, 'select_browser', { browser: 'firefox', profile: 'work' });
  assert.deepEqual(selected.structuredContent, { browser: 'firefox', profile: 'work' });
  assert.ok(replies.some(({ method }) => method === 'notifications/tools/list_changed'));
  const firefox = (await tool(6, 'browser_list_tabs')).structuredContent;
  assert.equal(firefox.browser, 'firefox');
  assert.notEqual(firefox.owner, chrome.owner);
  assert.equal(
    (await request(7, 'tools/list')).tools.some(({ name }) => name === 'browser_record'),
    false,
  );
  await tool(8, 'switch_browser', { browser: 'chrome' });
  assert.deepEqual((await tool(9, 'browser_list_tabs')).structuredContent, chrome);
  assert.equal(
    (await request(10, 'tools/list')).tools.some(({ name }) => name === 'browser_record'),
    true,
  );
  await tool(11, 'select_browser', { browser: 'chrome', profile: '' });
  assert.equal(replies.filter(({ method }) => method === 'notifications/tools/list_changed').length, 2);
});

test('custom initial socket survives switching without a configured directory', async (t) => {
  const dir = await directory(t);
  await host(t, dir, { browser: 'chrome' });
  await host(t, dir, { browser: 'firefox' });
  const socket = join(dir, 'custom.sock');
  await socketServer(t, socket, (channel) =>
    readMessages(channel, {
      onMessage: ({ id }) => channel.write(encodeMessage({ id, result: { custom: true } })),
      onError: assert.fail,
    }),
  );
  const { request, tool } = startMcp(t, undefined, socket);
  await request(1, 'initialize');
  await tool(2, 'select_browser', { browser: 'firefox' });
  assert.equal((await tool(3, 'browser_list_tabs')).structuredContent.browser, 'firefox');
  await tool(4, 'select_browser', { browser: 'chrome' });
  assert.deepEqual((await tool(5, 'browser_list_tabs')).structuredContent, { custom: true });
});

test('a cancelled discovery is silent after a later lookup completes', async (t) => {
  const dir = await directory(t);
  const { input, request, replies, tool } = startMcp(t, dir);
  await request(1, 'initialize');
  input.write(
    encodeMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_connected_browsers' } }),
  );
  input.write(encodeMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }));
  assert.deepEqual((await tool(3, 'list_connected_browsers')).structuredContent.browsers, []);
  assert.ok(!replies.some(({ id }) => id === 2));
});
