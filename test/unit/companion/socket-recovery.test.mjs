import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { promisify } from 'node:util';
import { startCompanion } from '../../../src/companion/companion.mjs';
import { encodeMessage, readMessages } from '../../../src/companion/wire.mjs';
import { bridgeVersion } from '../../../src/protocol/tools.js';

const hello = { type: 'hello', version: bridgeVersion, confirmsReady: true, keychain: process.platform === 'darwin' };

async function endpoint(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), 'ainsep-socket-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return join(directory, 'bridge.sock');
}

function crashListener(socket) {
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `import { createServer } from 'node:net';
       createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'));`,
      socket,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

function watchListens(t, socket) {
  const attempts = [];
  const listen = net.Server.prototype.listen;
  t.mock.method(net.Server.prototype, 'listen', function (...args) {
    if (args[0] === socket) {
      attempts.push({
        server: this,
        args,
        listening: this.listenerCount('listening'),
        errors: this.listenerCount('error'),
      });
    }
    return listen.apply(this, args);
  });
  return attempts;
}

function interceptFs(t, method, intercept) {
  const hook = t.mock.method(fs, method, intercept);
  syncBuiltinESMExports();
  t.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });
}

function beforeUnlink(t, socket, change) {
  const unlink = fs.unlink;
  interceptFs(t, 'unlink', async (path) => {
    if (path === socket) await change();
    return unlink(path);
  });
}

function whileStatingSocket(t, socket, change) {
  const lstat = fs.lstat;
  let count = 0;
  interceptFs(t, 'lstat', (path, options) => {
    const read = () => lstat(path, options);
    if (path !== socket) return read();
    assert.equal(options.bigint, true, 'socket identity uses bigint stats');
    return change(++count, read);
  });
}

async function startHost(t, socket) {
  const input = new PassThrough();
  const output = new PassThrough();
  const native = new EventEmitter();
  const messages = [];
  readMessages(output, {
    native: true,
    onMessage(message) {
      messages.push(message);
      native.emit(message.type, message);
    },
    onError: (error) => assert.fail(error),
  });
  const { promise: closed, resolve: onClose } = Promise.withResolvers();
  const host = await startCompanion({ input, output, socket, onClose });
  const close = () => {
    host.close();
    return closed;
  };
  t.after(close);
  return { close, input, messages, native };
}

async function connect(t, socket) {
  const client = net.createConnection(socket);
  t.after(() => client.destroy());
  await once(client, 'connect');
  return client;
}

async function request(t, socket, type) {
  const client = await connect(t, socket);
  const { promise, resolve, reject } = Promise.withResolvers();
  client.once('end', () => reject(new Error(`The companion ended the ${type} request without a reply.`)));
  readMessages(client, { onMessage: resolve, onError: reject });
  client.end(encodeMessage({ type }));
  return promise;
}

async function startSession(native, client) {
  const pending = new AbortController();
  const { signal } = pending;
  const session = once(native, 'session-start', { signal });
  const ended = once(client, 'end', { signal }).then(() => assert.fail('The companion refused a session slot.'));
  client.resume();
  client.write(encodeMessage({ type: 'session' }));
  try {
    await Promise.race([session, ended]);
  } finally {
    pending.abort();
  }
}

async function occupy(t, socket) {
  const listener = net.createServer((client) => client.end());
  listener.listen(socket);
  await once(listener, 'listening');
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  return listener;
}

test('recovers a socket left by SIGKILL with only one listening handler on the retry', async (t) => {
  const socket = await endpoint(t);
  crashListener(socket);
  assert.equal((await fs.lstat(socket)).isSocket(), true);
  const attempts = watchListens(t, socket);
  const host = await startHost(t, socket);
  const [{ server }] = attempts;
  assert.deepEqual(attempts, [
    { server, args: [socket], listening: 1, errors: 1 },
    { server, args: [socket], listening: 1, errors: 1 },
  ]);
  assert.equal(server.listenerCount('listening'), 0);
  assert.equal(server.listenerCount('error'), 1);
  assert.deepEqual(host.messages, [hello]);
  assert.equal((await fs.stat(socket)).mode & 0o777, 0o600);
  await host.close();
  await assert.rejects(fs.lstat(socket), { code: 'ENOENT' });
});

test('a bare probe preserves a companion before ready and leaves no session or connection behind', async (t) => {
  const socket = await endpoint(t);
  const attempts = watchListens(t, socket);
  const { close, input, messages, native } = await startHost(t, socket);
  const [{ server }] = attempts;
  const original = await fs.lstat(socket, { bigint: true });
  const accepted = once(server, 'connection').then(([peer]) => ({ peer, closed: once(peer, 'close') }));
  await assert.rejects(startHost(t, socket), { code: 'EADDRINUSE', companionListening: true });
  const { peer, closed } = await accepted;
  await closed;
  const destroy = t.mock.method(peer, 'destroy');
  assert.equal(await promisify(server.getConnections.bind(server))(), 0);
  assert.equal((await fs.lstat(socket, { bigint: true })).ino, original.ino);
  assert.equal(attempts.length, 2, 'the second companion attempted only its initial bind');
  assert.deepEqual(messages, [hello]);
  assert.deepEqual(await request(t, socket, 'probe'), { type: 'presence', version: bridgeVersion, ready: false });

  const ready = once(native, 'ready-confirmed');
  input.write(encodeMessage({ type: 'ready', version: bridgeVersion }, true));
  await ready;
  for (let i = 0; i < 16; i++) {
    await startSession(native, await connect(t, socket));
  }
  assert.deepEqual(await request(t, socket, 'session'), {
    type: 'unavailable',
    error: 'The Ainsep extension is not ready for another session.',
  });
  await close();
  assert.equal(destroy.mock.callCount(), 0, 'closing the host never revisits the closed probe');
});

test('refuses regular files and symlinks without changing either path or its target', async (t) => {
  const socket = await endpoint(t);
  const target = socket + '.target';
  await fs.writeFile(socket, 'keep');
  const error = { message: `The path ${socket} exists and is not a companion socket.` };
  await assert.rejects(startHost(t, socket), error);
  assert.equal(await fs.readFile(socket, 'utf8'), 'keep');

  await fs.unlink(socket);
  crashListener(target);
  await fs.symlink(target, socket);
  await assert.rejects(startHost(t, socket), error);
  assert.equal(await fs.readlink(socket), target);
  assert.equal((await fs.lstat(target)).isSocket(), true);
});

for (const stage of ['lstat', 'connect', 'unlink']) {
  test(`retries once when the path disappears before ${stage}`, async (t) => {
    const socket = await endpoint(t);
    crashListener(socket);
    const attempts = watchListens(t, socket);
    if (stage === 'unlink') {
      const unlink = fs.unlink;
      beforeUnlink(t, socket, () => unlink(socket));
    } else {
      whileStatingSocket(t, socket, async (_count, read) => {
        const previous = stage === 'connect' ? await read() : undefined;
        await fs.unlink(socket);
        return previous ?? read();
      });
    }
    const { messages } = await startHost(t, socket);
    assert.equal(attempts.length, 2);
    assert.deepEqual(messages, [hello]);
  });
}

test('preserves a replacement listener when the socket identity changes after probing', async (t) => {
  const socket = await endpoint(t);
  crashListener(socket);
  const attempts = watchListens(t, socket);
  const before = await fs.lstat(socket, { bigint: true });
  let replacement;
  whileStatingSocket(t, socket, async (count, read) => {
    if (count === 2) {
      await fs.rename(socket, socket + '.stale');
      replacement = await occupy(t, socket);
    }
    return read();
  });
  await assert.rejects(startHost(t, socket), { code: 'EADDRINUSE' });
  assert.equal(attempts.length, 2, 'the replacement and the initial bind each attempt to listen once');
  assert.equal(attempts[1].server, replacement);
  assert.notEqual((await fs.lstat(socket, { bigint: true })).ino, before.ino);
  const client = await connect(t, socket);
  await once(client, 'end');
});

test('does not retry when the refused socket disappears before the identity recheck', async (t) => {
  const socket = await endpoint(t);
  crashListener(socket);
  const attempts = watchListens(t, socket);
  whileStatingSocket(t, socket, async (count, read) => {
    if (count === 2) await fs.unlink(socket);
    return read();
  });
  await assert.rejects(startHost(t, socket), { code: 'EADDRINUSE' });
  assert.equal(attempts.length, 1);
  await assert.rejects(fs.stat(socket), { code: 'ENOENT' });
});

test('rethrows the second EADDRINUSE without probing again', async (t) => {
  const socket = await endpoint(t);
  crashListener(socket);
  const attempts = watchListens(t, socket);
  const realEmit = net.Server.prototype.emit;
  const errors = [];
  t.mock.method(net.Server.prototype, 'emit', function (event, ...args) {
    if (event === 'error' && this === attempts[0]?.server) errors.push(args[0]);
    return realEmit.call(this, event, ...args);
  });
  const unlink = fs.unlink;
  interceptFs(t, 'unlink', async (path) => {
    await unlink(path);
    if (path === socket) await occupy(t, socket);
  });

  await assert.rejects(startHost(t, socket), (error) => {
    assert.equal(error.code, 'EADDRINUSE');
    assert.equal(error, errors[1]);
    assert.notEqual(error, errors[0]);
    return true;
  });
  assert.equal(attempts.length, 3, 'there are only two companion binds and one competing bind');
  const client = await connect(t, socket);
  await once(client, 'end');
});

test('a probe error other than refusal or disappearance leaves the path untouched', async (t) => {
  const socket = await endpoint(t);
  crashListener(socket);
  const attempts = watchListens(t, socket);
  whileStatingSocket(t, socket, async (_count, read) => {
    const previous = await read();
    await fs.rename(socket, socket + '.stale');
    await fs.symlink(socket, socket);
    return previous;
  });
  const probe = net.createConnection;
  const probeError = Promise.withResolvers();
  t.mock.method(net, 'createConnection', (path) => {
    const client = probe(path);
    client.once('error', probeError.resolve);
    return client;
  });
  await assert.rejects(startHost(t, socket), (error) => {
    assert.equal(error.code, 'EADDRINUSE');
    assert.equal(error.companionListening, undefined);
    return true;
  });
  assert.equal((await probeError.promise).code, 'ELOOP');
  assert.equal(attempts.length, 1);
  assert.equal(await fs.readlink(socket), socket);
});

for (const stage of ['lstat', 'unlink']) {
  test(`propagates ${stage} errors other than a missing path`, async (t) => {
    const socket = await endpoint(t);
    crashListener(socket);
    const directory = dirname(socket);
    const replaceParent = async () => {
      // Keep both paths inside the temporary directory so its cleanup can remove them.
      const parent = join(directory, 'parent');
      await fs.rename(join(directory, 'nested'), parent);
      await fs.writeFile(join(directory, 'nested'), 'keep');
    };
    const nested = join(directory, 'nested', 'bridge.sock');
    const attempts = watchListens(t, nested);
    await fs.mkdir(dirname(nested), { mode: 0o700 });
    await fs.rename(socket, nested);
    if (stage === 'lstat') {
      whileStatingSocket(t, nested, async (_count, read) => {
        await replaceParent();
        return read();
      });
    } else {
      beforeUnlink(t, nested, replaceParent);
    }
    await assert.rejects(startHost(t, nested), { code: 'ENOTDIR', syscall: stage });
    assert.equal(attempts.length, 1);
    assert.equal((await fs.stat(join(directory, 'parent', 'bridge.sock'))).isSocket(), true);
  });
}
