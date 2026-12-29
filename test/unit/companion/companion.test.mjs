import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { startCompanion } from '../../../src/companion/companion.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { callWorkUnits } from '../../../src/protocol/capabilities.js';
import { callWorkUnitMs } from '../../../src/protocol/limits.js';
import { bridgeVersion } from '../../../src/protocol/tools.js';
import { FakeServer } from '../../fixtures/companion-sockets.mjs';

const unavailable = {
  type: 'unavailable',
  error: 'The Ainsep extension is not ready for another session.',
};

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ainsep-host-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function fixture(t, { open, output = new PassThrough(), keychain } = {}) {
  const socket = join(await temporaryDirectory(t), 'bridge.sock');
  await writeFile(socket, '');
  const input = new PassThrough();
  const messages = [];
  const timers = new Set();
  const delays = [];
  // A test that emits an output error on purpose allows it here, because this reader shares the stream.
  let outputErrorExpected = false;
  const created = t.mock.method(net, 'createServer', (accept) => new FakeServer(accept));
  readMessages(output, {
    native: true,
    onMessage: (message) => messages.push(message),
    onError: (error) => {
      if (!outputErrorExpected) assert.fail(error.message);
    },
  });
  const host = await startCompanion({
    input,
    output,
    socket,
    setTimeout(run, delay) {
      delays.push(delay);
      timers.add(run);
      return run;
    },
    clearTimeout: (run) => timers.delete(run),
    open,
    keychain,
  });
  const server = created.mock.calls[0].result;
  const closed = new Promise((resolve) => server.once('close', resolve));
  t.after(async () => {
    host.close();
    await closed;
  });
  const native = (message) => input.write(encodeMessage(message, true));
  const ready = () => native({ type: 'ready', version: bridgeVersion });
  const expectOutputError = () => {
    outputErrorExpected = true;
  };
  return { input, output, socket, server, host, closed, messages, native, ready, timers, delays, expectOutputError };
}

function call(client, id) {
  client.receive({ type: 'call', id, name: 'browser_list_tabs' });
}

test('the host rejects early clients and admits any number of sessions', async (t) => {
  const { socket, server, messages, native, ready } = await fixture(t);
  assert.equal((await stat(socket)).mode & 0o777, 0o600, 'the listening endpoint gets private permissions');
  const early = server.connect();
  assert.deepEqual(early.sent, [unavailable], 'clients are refused before the extension is ready');
  assert.equal(early.ended, true, 'a refused connection is ended');
  native(null);
  ready();
  for (let count = 0; count < 16; count++) server.connect();
  const extra = server.connect();
  assert.deepEqual(extra.sent, [], 'the seventeenth ready client is admitted');
  assert.equal(
    messages.filter(({ type }) => type === 'session-start').length,
    17,
    'every admitted client opens a browser session',
  );
});

test('the host ends only the named stopped session and drops a client with a malformed frame', async (t) => {
  const { server, native, messages, ready, timers } = await fixture(t);
  ready();
  const stopped = server.connect();
  const malformed = server.connect();
  const [first, second] = messages.filter(({ type }) => type === 'session-start');
  native({ type: 'session-stop', owner: 'unknown-owner' });
  assert.deepEqual(stopped.sent, [], 'an unknown owner gets no reply');
  const stoppedClosed = once(stopped, 'close');
  native({ type: 'session-stop', owner: first.owner });
  assert.deepEqual(stopped.sent, [{ type: 'unavailable', error: 'This browser session was stopped.' }]);
  assert.equal(stopped.ended, true, 'the stopped session is ended');
  await stoppedClosed;
  assert.deepEqual(messages.at(-1), { type: 'session-end', owner: first.owner });
  assert.equal(malformed.ended, false, 'another session stays open');

  call(malformed, 'pending');
  const pending = messages.at(-1);
  const closed = once(malformed, 'close');
  malformed.emit('data', Buffer.from('\n'));
  await closed;
  assert.equal(malformed.destroyed, true, 'the decoder destroys the malformed client');
  assert.deepEqual(
    messages.slice(-2),
    [
      { type: 'cancel', owner: second.owner, id: pending.id },
      { type: 'session-end', owner: second.owner },
    ],
    'disconnect cancels in-flight calls before ending the session',
  );
  assert.equal(timers.size, 0, 'disconnect retires the call timer');
});

test('the host validates request IDs, deduplicates calls and releases pending slots', async (t) => {
  const { server, messages, ready, timers } = await fixture(t);
  ready();
  const client = server.connect();
  client.receive(null);
  client.receive({ type: 'call', id: 1, name: 'browser_list_tabs' });
  client.receive({ type: 'cancel', id: 'never-sent' });
  for (let index = 0; index < 40; index++) call(client, String(index));
  call(client, '0');
  assert.deepEqual(client.sent, [], 'no number of pending calls is refused');
  assert.equal(messages.filter(({ type }) => type === 'call').length, 40, 'only unique string IDs reach the browser');
  client.receive({ type: 'cancel', id: '0' });
  assert.equal(messages.at(-1).type, 'cancel', 'cancelling a known call is forwarded');
  assert.equal(timers.size, 39, 'cancellation clears the timer');
});

test('a call behind another on the same tab also gets the time of the calls ahead of it', async (t) => {
  const { server, ready, delays } = await fixture(t);
  ready();
  const client = server.connect();
  const read = (id, tabId) => client.receive({ type: 'call', id, name: 'browser_snapshot', args: { tabId } });
  read('first', 7);
  read('second', 7);
  read('other', 8);
  const [own, queued, other] = delays.slice(-3);
  assert.equal(queued, own * 2);
  assert.equal(other, own);
});

test('the host retires a reply without writing to a destroyed socket', async (t) => {
  const { server, messages, native, ready, timers } = await fixture(t);
  ready();
  const client = server.connect();
  call(client, 'read');
  const { id, owner } = messages.at(-1);
  const closed = once(client, 'close');
  client.destroy();
  native({ type: 'result', id, result: { tabs: [] } });
  await closed;
  assert.deepEqual(client.sent, [], 'a reply is not written after destruction');
  assert.deepEqual(messages.at(-1), { type: 'session-end', owner }, 'the session still ends');
  assert.equal(
    messages.some(({ type }) => type === 'cancel'),
    false,
    'the retired call needs no cancel',
  );
  assert.equal(timers.size, 0, 'the reply cleared the timer before close');
});

for (const [name, args, entry] of [
  [
    'browser_batch',
    { steps: [{ name: 'browser_list_tabs', arguments: {} }] },
    { name: 'browser_list_tabs', omitted: true, tabId: 0 },
  ],
  [
    'browser_fill_form',
    { tabId: 7, fields: [{ ref: '00000000-0000-4000-8000-000000000000:1', kind: 'check', checked: true }] },
    null,
  ],
]) {
  test(`the host discards an invalid ${name} checkpoint receipt`, async (t) => {
    const { server, messages, native, ready, timers } = await fixture(t);
    ready();
    const client = server.connect();
    client.receive({ type: 'call', id: 'compound', name, args });
    const { id, owner } = messages.at(-1);
    native({ type: 'checkpoint', id, owner, progress: 1, entries: [entry] });
    const [expire] = timers;
    expire();
    assert.deepEqual(client.sent[0]?.result.entries, [], 'the timeout reports only validated checkpoint entries');
  });
}

test('the host posts only one session end if two sockets are assigned the same owner', async (t) => {
  const uuid = t.mock.method(crypto, 'randomUUID', () => 'same-owner');
  syncBuiltinESMExports();
  try {
    const { server, messages, ready } = await fixture(t);
    ready();
    const clients = [server.connect(), server.connect()];
    const closed = clients.map((client) => once(client, 'close'));
    for (const client of clients) client.destroy();
    await Promise.all(closed);
    assert.deepEqual(
      messages.filter(({ type }) => type === 'session-end'),
      [{ type: 'session-end', owner: 'same-owner' }],
      'closing a socket whose owner was already retired does nothing',
    );
  } finally {
    uuid.mock.restore();
    syncBuiltinESMExports();
  }
});

test('the host refuses a symlink, a shared directory and a directory owned by another user', async (t) => {
  const directory = await temporaryDirectory(t);
  const linked = join(directory, 'linked');
  const shared = join(directory, 'shared');
  await symlink(directory, linked);
  await mkdir(shared);
  await chmod(shared, 0o755);
  const error = { message: 'Ainsep socket directory must be owned by you and private.' };
  const start = (parent) => startCompanion({ socket: join(parent, 'bridge.sock') });
  await assert.rejects(start(linked), error, 'lstat rejects a symlink to a private directory');
  await assert.rejects(start(shared), error, 'group and world permissions are rejected');
  const uid = process.getuid();
  t.mock.method(process, 'getuid', () => uid + 1);
  await assert.rejects(start(directory), error, 'the directory must belong to the calling user');
});

test('listen failures propagate and chmod failures close the server', async (t) => {
  const socket = join(await temporaryDirectory(t), 'missing.sock');
  const create = t.mock.method(net, 'createServer', (accept) => {
    const server = new FakeServer(accept);
    server.listen = () => {
      queueMicrotask(() => server.emit('error', new Error('listen failed')));
      return server;
    };
    return server;
  });
  await assert.rejects(startCompanion({ socket }), { message: 'listen failed' }, 'listen errors reject startup');
  create.mock.mockImplementation((accept) => new FakeServer(accept));
  let closeCount = 0;
  await assert.rejects(
    startCompanion({ socket, onClose: () => closeCount++ }),
    { code: 'ENOENT' },
    'failure to set the endpoint permissions rejects startup',
  );
  assert.equal(closeCount, 1, 'a server that listened is closed before the failed start completes');
});

for (const [side, event] of [
  ['input', 'close'],
  ['input', 'end'],
  ['output', 'close'],
  ['output', 'finish'],
]) {
  test(`the native host closes if it already missed ${side} ${event} during startup`, { timeout: 5000 }, async (t) => {
    const socket = join(await temporaryDirectory(t), 'bridge.sock');
    const input = new PassThrough({ autoDestroy: false });
    const output = new PassThrough({ autoDestroy: false });
    const stream = side === 'input' ? input : output;
    const ended = once(stream, event);
    if (event === 'close') stream.destroy();
    else stream.end().resume();
    await ended;
    const closed = Promise.withResolvers();
    const host = await startCompanion({ input, output, socket, onClose: closed.resolve });
    t.after(() => host.close());
    await closed.promise;
    assert.equal(output.readableLength, 0, 'no greeting is written to a closed native session');
    await assert.rejects(stat(socket), { code: 'ENOENT' }, 'shutdown removes the listening socket');
  });
}

for (const event of ['input end', 'output error', 'server error']) {
  test(`the host closes once on ${event}`, async (t) => {
    const { server, input, output, closed, host, ready, expectOutputError } = await fixture(t);
    ready();
    const client = server.connect();
    let closes = 0;
    server.on('close', () => closes++);
    if (event === 'input end') input.emit('end');
    if (event === 'output error') {
      expectOutputError();
      output.emit('error', new Error(event));
    }
    if (event === 'server error') server.emit('error', new Error(event));
    await closed;
    host.close();
    assert.equal(client.destroyed, true, 'closing the host also destroys its clients');
    assert.equal(closes, 1, 'closing an already stopped host does not close the server again');
  });
}

const uploadRef = '00000000-0000-4000-8000-000000000000:1';

function fakeDisk(contents) {
  const gates = new Map();
  async function open(file) {
    if (!Object.hasOwn(contents, file)) throw Object.assign(new Error('raw'), { code: 'ENOENT' });
    let read = false;
    return {
      stat: async () => ({ isFile: () => true }),
      async read({ buffer, offset }) {
        await gates.get(file)?.promise;
        if (read) return { bytesRead: 0 };
        read = true;
        return { bytesRead: Buffer.from(contents[file]).copy(buffer, offset) };
      },
      close: async () => {},
    };
  }
  return { open, gates };
}

async function settle(predicate) {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) await setImmediate();
  assert.ok(predicate(), 'the upload settled');
}

function uploadCall(client, id, paths) {
  client.receive({ type: 'call', id, name: 'browser_upload', args: { tabId: 7, ref: uploadRef, paths } });
}

test('the host streams local files ahead of the upload call and waits for the output to drain', async (t) => {
  const disk = fakeDisk({ '/files/notes.txt': 'fixture' });
  const output = new PassThrough();
  const write = output.write.bind(output);
  const { server, messages, ready, delays, timers } = await fixture(t, { open: disk.open, output });
  ready();
  const client = server.connect();
  // A slow browser can fill the output buffer on a file chunk before it drains.
  let drained = false;
  t.mock.method(output, 'write', (chunk) => {
    const writable = write(chunk);
    if (drained) return writable;
    drained = true;
    queueMicrotask(() => output.emit('drain'));
    return false;
  });
  uploadCall(client, 'upload', ['/files/notes.txt']);
  await settle(() => messages.some(({ type }) => type === 'call'));
  const { owner } = messages.find(({ type }) => type === 'session-start');
  const [file, chunk, call] = messages.slice(-3);
  assert.deepEqual(file, {
    type: 'upload-file',
    index: 0,
    name: 'notes.txt',
    mimeType: 'text/plain',
    owner,
    id: call.id,
  });
  assert.deepEqual(chunk, {
    type: 'upload-chunk',
    index: 0,
    data: Buffer.from('fixture').toString('base64'),
    owner,
    id: call.id,
  });
  assert.ok(drained);
  assert.deepEqual(call.args.paths, ['/files/notes.txt'], 'the call follows its files');
  assert.deepEqual(client.sent, []);
  assert.deepEqual(delays.slice(-3), Array(3).fill(callWorkUnitMs), 'each delivered piece restarts the call deadline');
  assert.equal(timers.size, 1, 'only the newest deadline stays armed');
});

test('the host reports an unreadable path and cancels the staged upload', async (t) => {
  const disk = fakeDisk({ '/files/notes.txt': 'fixture' });
  const { server, messages, ready, timers } = await fixture(t, { open: disk.open });
  ready();
  const client = server.connect();
  uploadCall(client, 'missing', ['/files/notes.txt', '/files/missing.txt']);
  await settle(() => client.sent.length > 0);
  assert.deepEqual(client.sent, [{ id: 'missing', error: 'No file exists at /files/missing.txt.' }]);
  assert.deepEqual(
    messages.slice(-1).map(({ type }) => type),
    ['cancel'],
    'the extension is told to drop the call',
  );
  assert.equal(
    messages.some(({ type }) => type === 'call' || type === 'upload-file'),
    false,
    'no file or call reaches the extension',
  );
  assert.equal(timers.size, 0, 'the failed call retires its timer');
  const fileIds = ['00000000-0000-4000-8000-000000000001'];
  client.receive({ type: 'call', id: 'attached', name: 'browser_upload', args: { tabId: 7, ref: uploadRef, fileIds } });
  assert.deepEqual(
    messages.at(-1).args,
    { tabId: 7, ref: uploadRef, fileIds },
    'sidebar attachments go straight to the browser',
  );
});

test('a cancelled upload stops streaming and a late failure is not reported', async (t) => {
  const disk = fakeDisk({ '/files/notes.txt': 'fixture' });
  disk.gates.set('/files/notes.txt', Promise.withResolvers());
  const { server, messages, ready } = await fixture(t, { open: disk.open });
  ready();
  const client = server.connect();
  uploadCall(client, 'stopped', ['/files/notes.txt']);
  await settle(() => messages.some(({ type }) => type === 'upload-file'));
  client.receive({ type: 'cancel', id: 'stopped' });
  disk.gates.get('/files/notes.txt').resolve();
  await settle(() => messages.at(-1).type === 'cancel');
  for (let attempt = 0; attempt < 5; attempt++) await setImmediate();
  assert.deepEqual(
    messages.slice(-2).map(({ type }) => type),
    ['upload-file', 'cancel'],
    'no chunk or call follows the cancel',
  );
  assert.deepEqual(client.sent, []);

  const failing = Promise.withResolvers();
  disk.gates.set('/files/notes.txt', failing);
  uploadCall(client, 'late', ['/files/notes.txt']);
  await settle(() => messages.at(-1).type === 'upload-file');
  client.receive({ type: 'cancel', id: 'late' });
  failing.reject(new Error('raw read failure'));
  for (let attempt = 0; attempt < 5; attempt++) await setImmediate();
  assert.deepEqual(client.sent, [], 'a read failure after cancellation sends no second reply');
});

test('cancelling after the last file chunk prevents the upload call from posting', async (t) => {
  const disk = fakeDisk({ '/files/notes.txt': 'fixture' });
  const closing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const open = async (file) => ({
    ...(await disk.open(file)),
    async close() {
      closing.resolve();
      await release.promise;
    },
  });
  const { server, messages, ready } = await fixture(t, { open });
  ready();
  const client = server.connect();
  uploadCall(client, 'late-cancel', ['/files/notes.txt']);
  await closing.promise;
  assert.equal(messages.at(-1).type, 'upload-chunk');
  client.receive({ type: 'cancel', id: 'late-cancel' });
  release.resolve();
  await setImmediate();
  assert.equal(messages.at(-1).type, 'cancel');
  assert.equal(
    messages.some(({ type }) => type === 'call'),
    false,
  );
});

test('handoff wait uses no tool deadline and remains cancellable', async (t) => {
  const { server, native, ready, messages, timers } = await fixture(t);
  ready();
  const client = server.connect({ type: 'invalid' });
  client.receive(null);
  assert.ok(!messages.some(({ type }) => type === 'session-start'));
  client.receive({ type: 'call', id: 'handoff-wait', name: 'browser_handoff', args: { tabId: 7, action: 'wait' } });
  const [{ id, owner }] = messages.filter(({ type }) => type === 'call');
  assert.equal(timers.size, 0);
  client.receive({ type: 'cancel', id: 'handoff-wait' });
  assert.deepEqual(messages.at(-1), { type: 'cancel', id, owner });
  native({ type: 'result', id, result: { tabId: 7, status: 'ready' } });
  assert.deepEqual(client.sent, []);
});

test('a waiting approval card holds call deadlines and each call gets its full time again', async (t) => {
  const { server, native, ready, timers, delays } = await fixture(t);
  ready();
  const client = server.connect();
  client.receive({ type: 'call', id: 'wait', name: 'browser_handoff', args: { tabId: 7, action: 'wait' } });
  call(client, 'list');
  const [budget] = delays;
  native({ type: 'approvals', waiting: true });
  await settle(() => timers.size === 0);
  assert.equal(timers.size, 0, 'no deadline runs while the person decides');
  native({ type: 'approvals', waiting: false });
  await settle(() => timers.size === 1);
  assert.deepEqual(delays, [budget, budget], 'only the bounded call is armed again');
});

test('a batch streams the files of its upload steps and waits for a person without a deadline', async (t) => {
  const disk = fakeDisk({ '/files/notes.txt': 'fixture' });
  const { server, messages, ready, timers } = await fixture(t, { open: disk.open });
  ready();
  const client = server.connect();
  const steps = [
    { name: 'browser_handoff', arguments: { tabId: 7, action: 'wait' } },
    { name: 'browser_upload', arguments: { tabId: 7, ref: uploadRef, paths: ['/files/notes.txt'] } },
  ];
  client.receive({ type: 'call', id: 'batch', name: 'browser_batch', args: { steps } });
  await settle(() => messages.some(({ type }) => type === 'call'));
  assert.deepEqual(
    messages.slice(-3).map(({ type }) => type),
    ['upload-file', 'upload-chunk', 'call'],
  );
  assert.equal(timers.size, 0);
});

test('a sidebar stop ends only the named MCP connection', async (t) => {
  const { server, native, messages, ready, timers } = await fixture(t);
  ready();
  const stopped = server.connect();
  const other = server.connect();
  const [first] = messages.filter(({ type }) => type === 'session-start');
  call(stopped, 'before-stop');
  const request = messages.at(-1);
  const closed = once(stopped, 'close');
  native({ type: 'session-stop', owner: first.owner });
  assert.deepEqual(stopped.sent, [{ type: 'unavailable', error: 'This browser session was stopped.' }]);
  assert.equal(stopped.ended, true);
  call(stopped, 'after-stop');
  assert.equal(messages.at(-1), request);
  assert.equal(timers.size, 0);
  native({ type: 'result', id: request.id, result: { tabs: [] } });
  assert.equal(stopped.sent.length, 1, 'a late result cannot write to the ending socket');
  stopped.destroy();
  await closed;
  assert.equal(other.ended, false);
  assert.deepEqual(messages.at(-1), { type: 'session-end', owner: first.owner });
});

test('a refused greeting ends once even with another frame in the same chunk', async (t) => {
  const { server, ready } = await fixture(t);
  const socket = server.connect(null);
  socket.emit('data', Buffer.concat([encodeMessage({ type: 'session' }), encodeMessage({ type: 'call' })]));
  assert.deepEqual(socket.sent, [unavailable]);
  ready();
  const client = server.connect();
  client.receive({ type: 'call', id: 'local', name: 'list_connected_browsers' });
  assert.match(client.sent[0].error, /MCP session/);
});

test('a blocked upload releases the file on cancellation and output close', async (t) => {
  const disk = fakeDisk({ '/files/a': 'text' });
  let closes = 0;
  const open = async (file) => ({
    ...(await disk.open(file)),
    close: async () => {
      closes++;
    },
  });
  const { server, output, ready, timers } = await fixture(t, { open });
  ready();
  const client = server.connect();
  t.mock.method(output, 'write', () => false);
  for (const id of ['cancel', 'close']) {
    uploadCall(client, id, ['/files/a']);
    await settle(() => output.listenerCount('drain') === 1);
    if (id === 'cancel') client.receive({ type: 'cancel', id });
    else output.emit('close');
    await settle(() => output.listenerCount('drain') === 0);
  }
  await settle(() => closes === 2);
  assert.equal(timers.size, 0);
});

const fields = [
  { name: 'rows', kind: 'records', item: 'li', columns: [{ name: 'label', selector: 'span', type: 'text' }] },
];
const extract = { name: 'browser_extract', arguments: { tabId: 7, fields, scroll: true, timeoutMs: 180_000 } };
const keyboard = { name: 'browser_keyboard', arguments: { tabId: 7, text: 'a🪴b', pacing: 75_000 } };

test('the companion budgets scrolling extraction and Unicode typing in standalone calls and batches', async (t) => {
  const { server, ready, delays, messages } = await fixture(t);
  ready();
  const steps = [
    [extract, 180_000],
    [keyboard, 150_000],
    [{ name: 'browser_batch', arguments: { steps: [extract, keyboard] } }, 330_000],
    [{ ...extract, arguments: { tabId: 7, fields, scroll: true } }, 0],
    [{ ...extract, arguments: { tabId: 7, fields } }, 0],
    [{ ...keyboard, arguments: { tabId: 7, keys: 'Enter' } }, 0],
    [{ ...keyboard, arguments: { tabId: 7, text: 'abc' } }, 0],
    [{ ...keyboard, arguments: { tabId: 7, text: '🪴', pacing: 75_000 } }, 0],
    // A tab can show a very large PDF, so reading a page leaves time for one.
    [{ name: 'browser_page_text', arguments: { tabId: 7 } }, 600_000],
    [{ name: 'browser_open', arguments: { url: 'https://fixture.test', read: 'text' } }, 600_000],
    [
      { name: 'browser_open', arguments: { urls: ['https://fixture.test', 'https://fixture.test'], read: 'text' } },
      1_200_000,
    ],
    [{ name: 'browser_open', arguments: { url: 'https://fixture.test' } }, 0],
    [{ name: 'browser_evaluate', arguments: { tabId: 7, expression: '1', timeoutMs: 90_000 } }, 90_000],
    [{ name: 'browser_evaluate', arguments: { tabId: 7, expression: '1' } }, 0],
  ];
  for (const [index, [{ name, arguments: args }]] of steps.entries()) {
    // A session per step keeps the unanswered calls of the earlier steps out of its way.
    server.connect().receive({ type: 'call', id: String(index), name, args });
    assert.equal(messages.at(-1).name, name);
  }
  assert.deepEqual(
    delays,
    steps.map(([{ name, arguments: args }, duration]) => callWorkUnits(name, args) * callWorkUnitMs + duration),
  );
});

test('transition results acknowledge only the owning socket and only after its write completes', async (t) => {
  const { server, native, messages, ready, timers } = await fixture(t);
  ready();
  const stopped = server.connect();
  call(stopped, 'stop');
  const { id, owner } = messages.at(-1);
  call(stopped, 'pending');
  const write = stopped.write.bind(stopped);
  let written;
  t.mock.method(stopped, 'write', (frame, callback) => {
    written = callback;
    return write(frame);
  });
  const result = { type: 'result', id, owner, transition: true, result: { accepted: true } };
  native({ ...result, transition: 'true' });
  native({ ...result, owner: 'wrong session' });
  assert.deepEqual(stopped.sent, []);
  native(result);
  native(result);
  assert.deepEqual(stopped.sent, [{ id: 'stop', result: { accepted: true } }]);
  assert.equal(
    messages.some(({ type }) => type === 'result-forwarded'),
    false,
  );
  assert.equal(stopped.ended, false);
  written();
  assert.deepEqual(messages.at(-1), { type: 'result-forwarded', id, owner });
  native({ type: 'session-stop', owner });
  assert.deepEqual(stopped.sent.slice(1), [{ type: 'unavailable', error: 'This browser session was stopped.' }]);
  assert.equal(timers.size, 0);
});

test('a failed socket write has no forwarding acknowledgement', async (t) => {
  const { server, native, messages, ready } = await fixture(t);
  ready();
  const client = server.connect();
  call(client, 'profile');
  const { id, owner } = messages.at(-1);
  t.mock.method(client, 'write', (_frame, callback) => callback(new Error('Socket closed')));
  native({ type: 'result', id, owner, transition: true, result: { saved: true } });
  assert.equal(
    messages.some(({ type }) => type === 'result-forwarded'),
    false,
  );
});

test('key storage requests from the extension get the keychain reply', async (t) => {
  const reply = { type: 'secret-result', id: '1', ok: true };
  const keychain = { available: true, handle: t.mock.fn(async () => reply) };
  const { native, messages } = await fixture(t, { keychain });
  const request = { type: 'secret', id: '1', op: 'delete', key: 'entry-1' };
  native(request);
  await setImmediate();
  assert.deepEqual(keychain.handle.mock.calls[0].arguments, [request]);
  assert.equal(messages[0].keychain, true);
  assert.deepEqual(messages.at(-1), reply);
});
