import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverBrowsers, mismatchAdvice } from '../../../src/companion/browser-discovery.mjs';
import { startCompanion } from '../../../src/companion/companion.mjs';
import { serveMcp } from '../../../src/companion/mcp.mjs';
import { socketPath } from '../../../src/companion/registration/socket-path.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { bridgeVersion } from '../../../src/protocol/tools.js';

const older = bridgeVersion - 1;
const newer = bridgeVersion + 1;

async function directory(t) {
  const dir = await mkdtemp('/tmp/ainsep-mismatch-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A companion of another version, which answers probes and fails every call.
async function otherHost(t, socket, presence) {
  const channels = new Set();
  const server = net.createServer((channel) => {
    channels.add(channel);
    channel.on('error', () => {});
    readMessages(channel, {
      onError: () => channel.destroy(),
      onMessage(message) {
        if (message.type === 'probe') channel.end(encodeMessage({ type: 'presence', ready: true, ...presence }));
        if (message.type === 'call') channel.write(encodeMessage({ id: message.id, error: 'Unsupported tool.' }));
      },
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  await chmod(socket, 0o600);
  t.after(() => {
    for (const channel of channels) channel.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
}

function note(dir, extension, { browser = 'chrome', profile = '', companion = bridgeVersion } = {}) {
  const path = `${socketPath(profile, dir, browser)}.mismatch`;
  return writeFile(path, JSON.stringify({ extension, companion }), { mode: 0o600 }).then(() => path);
}

function startMcp(t, socketDirectory) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = new Map();
  const mcp = serveMcp({ input, output, socketDirectory });
  t.after(mcp.close);
  readMessages(output, { onError: assert.fail, onMessage: (message) => replies.set(message.id, message.result) });
  async function request(id, method, params) {
    input.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
    for (let attempt = 0; attempt < 200 && !replies.has(id); attempt++) await delay(5);
    assert.ok(replies.has(id), `no response to ${method}`);
    return replies.get(id);
  }
  return {
    start: () => request('start', 'initialize'),
    tool: (id, name, args = {}) => request(id, 'tools/call', { name, arguments: args }),
  };
}

const text = (reply) => reply.content[0].text;

test('an agent is told that its MCP server is older than the browser, on every reply that lacks that browser', async (t) => {
  const dir = await directory(t);
  await otherHost(t, socketPath('', dir), { version: newer });
  await otherHost(t, socketPath('work', dir, 'firefox'), { version: older });
  const { start, tool } = startMcp(t, dir);
  await start();

  const listed = (await tool(1, 'list_connected_browsers')).structuredContent;
  assert.deepEqual(listed.browsers, [], 'the version check still keeps other versions off the list');
  const [chrome, firefox] = listed.versionMismatch;
  assert.match(
    chrome.message,
    new RegExp(`^chrome is connected with bridge version ${newer}.*Restart or reconnect the MCP client`),
  );
  assert.match(firefox.message, /^firefox \(profile “work”\) is connected.*Update and reload the AINSEP extension/);
  assert.deepEqual([firefox.browser, firefox.profile], ['firefox', 'work']);

  const selected = await tool(2, 'select_browser', { browser: 'firefox', profile: 'work' });
  assert.equal(selected.isError, true);
  assert.equal(
    text(selected),
    `That browser and profile are not connected. Use list_connected_browsers to discover active connections. ${firefox.message}`,
  );
  const failed = await tool(3, 'browser_list_tabs');
  assert.equal(text(failed), `Unsupported tool. ${chrome.message}`, 'a failing call names the selected browser only');
});

test('an agent is told which side to update when the extension and its companion cannot connect', async (t) => {
  const dir = await directory(t);
  await note(dir, older);
  await note(dir, newer, { browser: 'firefox' });
  const { start, tool } = startMcp(t, dir);
  await start();

  const listed = (await tool(1, 'list_connected_browsers')).structuredContent;
  const [chrome, firefox] = listed.versionMismatch;
  assert.match(chrome.message, new RegExp(`extension with bridge version ${older}.*Update and reload the extension`));
  assert.match(firefox.message, /Reinstall the companion from the sidebar Settings, then restart or reconnect/);
  assert.equal(
    text(await tool(2, 'browser_list_tabs')),
    `Open the Ainsep side panel and connect the local companion. ${chrome.message}`,
  );
});

test('advice covers other browsers only when the selected one is not there at all', async (t) => {
  const dir = await directory(t);
  const chrome = { browser: 'chrome', profile: '' };
  assert.equal(await mismatchAdvice(dir, chrome), '');
  await note(dir, older, { browser: 'firefox' });
  assert.match(await mismatchAdvice(dir, chrome), /^ firefox has an AINSEP extension/);
  await otherHost(t, socketPath('', dir), { version: bridgeVersion });
  assert.equal(await mismatchAdvice(dir, chrome), '', 'the selected browser is connected on this version');
  const shared = join(dir, 'shared');
  await mkdir(shared);
  await chmod(shared, 0o755);
  assert.equal(await mismatchAdvice(shared, chrome), '', 'a directory that is not private adds nothing');
});

test('discovery ignores notes that are stale, unreadable or not notes, and presences without a version', async (t) => {
  const dir = await directory(t);
  const stale = await note(dir, older);
  const sixMinutesAgo = new Date(Date.now() - 6 * 60_000);
  await utimes(stale, sixMinutesAgo, sixMinutesAgo);
  await writeFile(`${socketPath('broken', dir)}.mismatch`, '{', { mode: 0o600 });
  await writeFile(`${socketPath('words', dir)}.mismatch`, '{"extension":"1","companion":2}', { mode: 0o600 });
  await writeFile(`${socketPath('half', dir)}.mismatch`, '{"extension":1}', { mode: 0o600 });
  await mkdir(`${socketPath('folder', dir)}.mismatch`);
  await otherHost(t, socketPath('unversioned', dir), { version: 'next' });
  await otherHost(t, socketPath('waiting', dir), { version: newer, ready: false });
  assert.deepEqual(await discoverBrowsers(dir), { browsers: [], mismatched: [] });
});

async function companion(t, dir) {
  const input = new PassThrough();
  const output = new PassThrough();
  const greeted = Promise.withResolvers();
  const confirmed = Promise.withResolvers();
  readMessages(output, {
    native: true,
    onError: assert.fail,
    onMessage: (message) => (message.type === 'hello' ? greeted : confirmed).resolve(message),
  });
  const closed = Promise.withResolvers();
  const endpoint = await startCompanion({ input, output, socketDirectory: dir, onClose: closed.resolve });
  t.after(async () => {
    endpoint.close();
    await closed.promise;
  });
  await greeted.promise;
  return {
    ready: (version) => input.write(encodeMessage({ type: 'ready', version }, true)),
    confirmed: confirmed.promise,
    closed: closed.promise,
  };
}

test('the companion leaves a note for an extension it cannot serve and removes it once one connects', async (t) => {
  const dir = await directory(t);
  const path = `${socketPath('', dir)}.mismatch`;
  const first = await companion(t, dir);
  first.ready(older);
  await first.closed;
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { extension: older, companion: bridgeVersion });
  assert.match((await discoverBrowsers(dir)).mismatched[0].message, /Update and reload the extension/);

  const second = await companion(t, dir);
  second.ready(bridgeVersion);
  await second.confirmed;
  assert.ok(!(await readdir(dir)).includes('bridge.sock.mismatch'));
});

test('a note that cannot be written or removed does not stop the companion', async (t) => {
  const dir = await directory(t);
  const path = `${socketPath('', dir)}.mismatch`;
  await mkdir(path);
  await writeFile(join(path, 'keep'), 'Existing data');
  const first = await companion(t, dir);
  first.ready(older);
  await first.closed;
  assert.deepEqual(await discoverBrowsers(dir), { browsers: [], mismatched: [] });
  const second = await companion(t, dir);
  second.ready(bridgeVersion);
  assert.deepEqual(await second.confirmed, { type: 'ready-confirmed', version: bridgeVersion });
  assert.deepEqual(await discoverBrowsers(dir), { browsers: [{ browser: 'chrome', profile: '' }], mismatched: [] });
  assert.equal(await readFile(join(path, 'keep'), 'utf8'), 'Existing data', 'unwritable note paths are left intact');
});
