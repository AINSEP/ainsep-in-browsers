import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { validateProfileAlias } from '../protocol/profile.js';
import { bridgeVersion } from '../protocol/tools.js';
import { validatePlatformCall } from '../protocol/capabilities.js';
import { socketName, targetPlatform } from './registration/targets.mjs';
import { encodeMessage, readMessages } from './wire.mjs';

const maxClients = 16;
const maxPending = 12;
const maxSocketPathBytes = 103;

// `browser` is an install target (see targets.mjs), so each browser build and alias gets its own socket.
export function socketPath(profile, directory = process.env.AINSEP_SOCKET_DIR || `/tmp/ainsep-${process.getuid?.()}`, browser = 'chrome') {
  const alias = validateProfileAlias(profile);
  const name = socketName(browser, alias);
  if (!path.isAbsolute(directory) || process.getuid === undefined) throw new Error('Ainsep requires a local Unix socket directory.');
  const socket = path.join(directory, name);
  if (Buffer.byteLength(socket) > maxSocketPathBytes) throw new Error('The Ainsep socket path is too long. Set AINSEP_SOCKET_DIR to a shorter absolute path.');
  return socket;
}

async function verifyDirectory(socket) {
  const directory = path.dirname(socket);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Ainsep socket directory must be owned by you and private.');
  }
}

function response(destination, message, native = false) {
  if (destination.destroyed) return;
  destination.write(encodeMessage(message, native));
}

function receiveClientRequest(request, client, { platform, cancel, pending, post }) {
  const { connection } = client;
  if (request?.type === 'cancel') {
    cancel(client.requests.get(request.id));
    return;
  }
  if (request?.type !== 'call' || typeof request.id !== 'string' || client.requests.has(request.id)) return;
  let args;
  try {
    if (client.requests.size >= maxPending) throw new Error('Too many pending browser tool calls.');
    args = validatePlatformCall(platform, request.name, request.args);
  } catch (error) {
    response(connection, { id: request.id, error: error.message });
    return;
  }
  const id = randomUUID();
  const timer = setTimeout(() => {
    cancel(id);
    response(connection, { id: request.id, error: 'The browser call timed out. Inspect the page before retrying an action.' });
  }, 110_000);
  pending.set(id, { requestId: request.id, client, timer });
  client.requests.set(request.id, id);
  post({ type: 'call', owner: client.owner, id, name: request.name, args });
}

function bindClients({ platform, state, clients, pending, post }) {
  function cancel(id) {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    call.client.requests.delete(call.requestId);
    clearTimeout(call.timer);
    post({ type: 'cancel', owner: call.client.owner, id });
  }

  function drop(client) {
    if (!clients.delete(client.owner)) return;
    for (const id of client.requests.values()) cancel(id);
    post({ type: 'session-end', owner: client.owner });
  }

  return function acceptClient(connection) {
    if (!state.ready || clients.size >= maxClients) {
      connection.end(encodeMessage({ type: 'unavailable', error: 'The Ainsep extension is not ready for another session.' }));
      return;
    }
    const client = { owner: randomUUID(), connection, requests: new Map() };
    clients.set(client.owner, client);
    post({ type: 'session-start', owner: client.owner });
    connection.once('close', () => drop(client));
    readMessages(connection, {
      onError: () => connection.destroy(),
      onMessage: (request) => receiveClientRequest(request, client, { platform, cancel, pending, post }),
    });
  };
}

function receiveNativeMessage(message, { state, clients, pending, post, close }) {
  if (message?.type === 'ready') {
    if (message.version === bridgeVersion) {
      state.ready = true;
      post({ type: 'ready-confirmed', version: bridgeVersion });
    } else close();
  }
  if (message?.type === 'session-rejected') {
    const client = clients.get(message.owner);
    if (client) client.connection.end(encodeMessage({ type: 'unavailable', error: 'The browser has too many sessions.' }));
  }
  if (message?.type !== 'result') return;
  const call = pending.get(message.id);
  if (!call) return;
  clearTimeout(call.timer);
  pending.delete(message.id);
  call.client.requests.delete(call.requestId);
  response(call.client.connection, { id: call.requestId, result: message.result, error: message.error });
}

async function listen(server, socket, close) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', close);
  try { await chmod(socket, 0o600); } catch (error) { close(); throw error; }
}

// `browser` is an install target. Its engine decides which tool calls are valid.
export async function startCompanion({ input = process.stdin, output = process.stdout, profile, browser = 'chrome',
  socket = socketPath(profile, undefined, browser), onClose = () => {} } = {}) {
  const platform = targetPlatform(browser);
  await verifyDirectory(socket);
  const clients = new Map();
  const pending = new Map();
  const state = { ready: false };
  let closed = false;
  const post = (message) => response(output, message, true);

  const server = net.createServer(bindClients({ platform, state, clients, pending, post }));

  function close() {
    if (closed) return;
    closed = true;
    for (const { connection } of clients.values()) connection.destroy();
    server.close(onClose);
  }

  await listen(server, socket, close);
  input.once('end', close);
  output.once('error', close);
  readMessages(input, {
    native: true,
    onError: close,
    onMessage: (message) => receiveNativeMessage(message, { state, clients, pending, post, close }),
  });
  post({ type: 'hello', version: bridgeVersion, confirmsReady: true });
  return { close };
}
