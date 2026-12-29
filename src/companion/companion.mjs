import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fitsMessage, fitToolReply } from '../protocol/replies.js';
import { developerEvent } from '../protocol/developer-events.js';
import { developerEventWriter } from './developer-events.mjs';
import { readToolFailure, toolFailures } from '../protocol/errors.js';
import { bridgeVersion } from '../protocol/tools.js';
import { versionNote } from './version-mismatch.mjs';
import {
  browserSelectionError,
  companionTools,
  callWorkUnits,
  validatePlatformCall,
} from '../protocol/capabilities.js';
import {
  callWorkUnitMs,
  defaultInboxWaitMs,
  pdfFetchMs,
  pdfReadMs,
  maxCompoundReceiptBytes,
  maxTimerDelayMs,
} from '../protocol/limits.js';
import { targetPlatform } from './registration/targets.mjs';
import { socketPath } from './registration/socket-path.mjs';
import { createKeychain } from './keychain.mjs';
import { sendFiles } from './upload.mjs';
import { encodeMessage, readMessages } from './wire.mjs';

export { socketPath } from './registration/socket-path.mjs';

const timeoutError = 'The browser call timed out. Inspect the page before retrying an action.';
const partialTimeoutError = 'The browser call timed out. Delivery of the in-flight step is uncertain. Inspect the page before retrying.';

async function verifyDirectory(socket) {
  const directory = path.dirname(socket);
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('Ainsep socket directory must be owned by you and private.');
  }
}

function response(destination, message, native = false) {
  if (destination.destroyed) return true;
  return destination.write(encodeMessage(message, native));
}

function receiveClientRequest(request, client, bridge) {
  if (request?.type === 'cancel') {
    cancelCall(client.requests.get(request.id), bridge);
    return;
  }
  if (request?.type !== 'call' || typeof request.id !== 'string' || client.requests.has(request.id)) return;
  let args;
  try {
    if (companionTools.has(request.name)) throw new Error(browserSelectionError);
    args = validatePlatformCall(bridge.platform, request.name, request.args);
  } catch (error) {
    response(client.connection, { id: request.id, error: error.message });
    return;
  }
  acceptCall({ requestId: request.id, name: request.name, args }, client, bridge);
}

function requestedDuration(name, args) {
  if (name === 'browser_chat_inbox') return args.waitMs ?? defaultInboxWaitMs;
  if (['browser_wait', 'browser_extract', 'browser_evaluate'].includes(name)) return args.timeoutMs ?? 0;
  // The typing driver sends one event sequence per code point and pauses only between characters.
  if (name === 'browser_keyboard' && args.pacing) return ([...args.text].length - 1) * args.pacing;
  if (name === 'browser_diagnostics') return args.durationMs ?? 0;
  if (name === 'browser_batch') {
    return args.steps.reduce((total, step) => total + requestedDuration(step.name, step.arguments), 0);
  }
  return pdfDuration(name, args);
}

// A tab can show a very large PDF, which takes minutes to fetch and read.
function pdfDuration(name, args) {
  const pdfMs = pdfFetchMs + pdfReadMs;
  if (name === 'browser_page_text') return pdfMs;
  return name === 'browser_open' && args.read ? (args.urls?.length ?? 1) * pdfMs : 0;
}

function armDeadline(id, remaining, bridge) {
  const { now, pending, setTimer } = bridge;
  const call = pending.get(id);
  if (!call) return;
  call.timer = remaining > maxTimerDelayMs
    ? setTimer(() => armDeadline(id, Math.max(0, call.deadline - now()), bridge), maxTimerDelayMs)
    : setTimer(() => expireCall(id, bridge), remaining);
}

const callSteps = (name, args) =>
  name === 'browser_batch' ? args.steps.map((step) => ({ name: step.name, args: step.arguments })) : [{ name, args }];

const waitsForPerson = ({ name, args }) => name === 'browser_handoff' && args.action === 'wait';

const uploadPaths = ({ name, args }) => (name === 'browser_upload' && args.paths) || [];

// A human handoff may take longer than the ordinary browser tool deadline, so it has none.
function callBudget(name, args) {
  if (callSteps(name, args).some(waitsForPerson)) return Infinity;
  // Leave room for every requested wait before applying the stalled-companion deadline.
  return callWorkUnits(name, args) * callWorkUnitMs + requestedDuration(name, args);
}

// No call can stall while a card waits for the person. Each gets its full time again afterwards.
function holdDeadlines({ waiting }, bridge) {
  for (const [id, call] of bridge.pending) {
    if (call.budget === Infinity) continue;
    bridge.clearTimer(call.timer);
    call.deadline = waiting ? Infinity : bridge.now() + call.budget;
    if (!waiting) armDeadline(id, call.budget, bridge);
  }
}

// Calls on one tab take turns, so a later call also has the time of those ahead of it.
function queuedMs({ tabId }, client, { pending }) {
  if (tabId === undefined) return 0;
  const ahead = [...client.requests.values()].map((id) => pending.get(id));
  const sameTab = ahead.filter((call) => call.args.tabId === tabId && call.budget !== Infinity);
  return Math.max(0, ...sameTab.map(({ budget }) => budget));
}

function acceptCall({ requestId, name, args }, client, bridge) {
  const { now, pending, post } = bridge;
  const id = randomUUID();
  const message = { type: 'call', owner: client.owner, id, name, args };
  // The native envelope adds the session owner to the socket request.
  if (!fitsMessage(message)) {
    response(client.connection, { id: requestId, error: 'The browser request exceeds the companion message size limit.' });
    return;
  }
  const budget = callBudget(name, args) + queuedMs(args, client, bridge);
  const call = { requestId, client, name, args, budget, deadline: now() + budget, entries: [] };
  pending.set(id, call);
  client.requests.set(requestId, id);
  if (budget !== Infinity) armDeadline(id, budget, bridge);
  const paths = callSteps(name, args).flatMap(uploadPaths);
  if (paths.length) void forwardUpload(message, { paths, call }, bridge);
  else post(message);
}

// A large upload keeps its call alive while its pieces keep moving.
function restartDeadline(id, call, bridge) {
  // Waiting for a person has no deadline, and arriving pieces must not give it one.
  if (call.deadline === Infinity) return;
  const { now, clearTimer } = bridge;
  clearTimer(call.timer);
  call.deadline = now() + call.budget;
  // A call that ended meanwhile has left the pending map, so no new timer is set for it.
  armDeadline(id, call.budget, bridge);
}

// Local files travel ahead of the call in chunks, and the extension reassembles them by call ID.
async function forwardUpload(message, { paths, call }, bridge) {
  const { id, owner } = message;
  call.upload = new AbortController();
  const isLive = () => bridge.pending.get(id) === call;
  try {
    const send = async (part) => {
      await bridge.send({ ...part, owner, id }, call.upload.signal);
      restartDeadline(id, call, bridge);
    };
    if ((await sendFiles(paths, { isLive, send, open: bridge.open })) && isLive()) bridge.post(message);
  } catch (error) {
    if (!isLive()) return;
    cancelCall(id, bridge);
    response(call.client.connection, { id: call.requestId, error: error.message });
  }
}

function retireCall(id, { pending, clearTimer }) {
  const call = pending.get(id);
  if (!call) return;
  pending.delete(id);
  call.upload?.abort();
  call.client.requests.delete(call.requestId);
  clearTimer(call.timer);
  return call;
}

function cancelCall(id, bridge) {
  const call = retireCall(id, bridge);
  if (call) bridge.post({ type: 'cancel', owner: call.client.owner, id });
  return call;
}

function timeoutReply({ name, args, entries }) {
  const errorDetails = toolFailures.timeout;
  const result = { complete: false, entries, status: 'inspect_before_continuing', error: partialTimeoutError, errorDetails };
  if (name === 'browser_fill_form' || name === 'browser_form_fill') {
    result.tabId = args.tabId;
    if (entries.length < args.fields.length) result.failedField = entries.length + 1;
    return { result };
  }
  if (name === 'browser_batch') {
    const next = args.steps[entries.length];
    if (next) result.failedTool = next.name;
    return { result };
  }
  return { error: timeoutError, errorDetails };
}

function expireCall(id, bridge) {
  const call = cancelCall(id, bridge);
  if (call) response(call.client.connection, fitToolReply({ id: call.requestId, ...timeoutReply(call) }));
}

function nativeSessionStart(owner, request) {
  const clientApprovals = request.type === 'session' && request.clientApprovals === true;
  return { type: 'session-start', owner, label: request.label, ...(clientApprovals && { clientApprovals }) };
}

function bindClients(state, clients, bridge) {
  const { post } = bridge;

  function drop(client) {
    if (!clients.delete(client.owner)) return;
    for (const id of client.requests.values()) cancelCall(id, bridge);
    post({ type: 'session-end', owner: client.owner });
  }

  return function acceptClient(connection) {
    state.connections.add(connection);
    let client;
    let closing = false;
    function end(message) {
      closing = true;
      // Flush the final reply and close both sides even if the client keeps its write side open.
      connection.end(encodeMessage(message), () => connection.destroy());
    }
    connection.once('close', () => {
      state.connections.delete(connection);
      if (client) drop(client);
    });
    readMessages(connection, {
      onError: () => connection.destroy(),
      onMessage(request) {
        if (closing) return;
        if (client) return receiveClientRequest(request, client, bridge);
        if (request?.type === 'probe') {
          end({ type: 'presence', version: bridgeVersion, ready: state.ready });
          return;
        }
        if (request?.type !== 'session' && request?.type !== 'call') return;
        if (!state.ready) {
          end({ type: 'unavailable', error: 'The Ainsep extension is not ready for another session.' });
          return;
        }
        const notify = developerEventWriter(connection, (event) => response(connection, event));
        client = { owner: randomUUID(), connection, end, requests: new Map(), notify };
        clients.set(client.owner, client);
        post(nativeSessionStart(client.owner, request));
        receiveClientRequest(request, client, bridge);
      },
    });
  };
}

function matchesBatchEntry(entry, name) {
  if (entry?.name !== name) return false;
  // The error and tool name are the two base fields, with optional validated recovery metadata.
  if (typeof entry.error === 'string') return matchesErrorEntry(entry, 2);
  if (entry.omitted === true) return matchesOmittedBatchEntry(entry);
  return Object.keys(entry).length === 2 && entry.result && typeof entry.result === 'object'
    && !Array.isArray(entry.result) && Buffer.byteLength(JSON.stringify(entry.result)) <= maxCompoundReceiptBytes;
}

function matchesErrorEntry(entry, fieldCount) {
  const count = Object.keys(entry).length;
  if (entry.errorDetails === undefined) return count === fieldCount;
  return Boolean(readToolFailure(entry.errorDetails)) && count === fieldCount + 1;
}

function matchesOmittedBatchEntry(entry) {
  const { tabId } = entry;
  // Omitted results carry only the tool name, omission marker and any known tab ID.
  return tabId === undefined ? Object.keys(entry).length === 2
    : Number.isSafeInteger(tabId) && tabId > 0 && Object.keys(entry).length === 3;
}

function matchesFormEntry(entry, field) {
  if (entry?.field !== field) return false;
  const { dispatched, observed, checked } = entry;
  return [true, false, 'queued', 'unknown'].includes(dispatched)
    && (observed === undefined || typeof observed === 'string')
    && (checked === undefined || checked === null || typeof checked === 'boolean')
    && Object.keys(entry).every((key) => ['field', 'dispatched', 'observed', 'checked'].includes(key))
    && Buffer.byteLength(JSON.stringify(entry)) <= maxCompoundReceiptBytes;
}

function matchesFillEntry(entry, field) {
  if (entry?.field !== field || Buffer.byteLength(JSON.stringify(entry)) > maxCompoundReceiptBytes) return false;
  // Each outcome carries the field index, dispatch status and either verification or an error.
  if (entry.dispatched === true) return typeof entry.verified === 'boolean' && Object.keys(entry).length === 3;
  // A failed form field carries its index, dispatch status and error message.
  return [false, 'unknown'].includes(entry.dispatched) && typeof entry.error === 'string' && matchesErrorEntry(entry, 3);
}

function checkpointMatches(call, { owner, progress, entries }) {
  // The native decoder has already enforced the wire size limit.
  if (owner !== call.client.owner || !Array.isArray(entries) || progress !== call.entries.length + entries.length
    || !entries.length) return false;
  const start = call.entries.length;
  const { name, args } = call;
  if (name === 'browser_batch') {
    return progress <= args.steps.length && entries.every((entry, index) => matchesBatchEntry(entry, args.steps[start + index].name));
  }
  if (name === 'browser_form_fill') {
    return progress <= args.fields.length && entries.every((entry, index) => matchesFillEntry(entry, start + index + 1));
  }
  return name === 'browser_fill_form' && progress <= args.fields.length
    && entries.every((entry, index) => matchesFormEntry(entry, start + index + 1));
}

function receiveNativeReply(message, bridge) {
  const { id, type } = message;
  const call = bridge.pending.get(id);
  if (!call) return;
  if (type === 'checkpoint') {
    if (!checkpointMatches(call, message)) return;
    // Each native checkpoint normally carries only new receipts, keeping progress messages small.
    call.entries.push(...message.entries);
  }
  if (bridge.now() >= call.deadline) return expireCall(id, bridge);
  if (type === 'checkpoint') return;
  if (!matchesTransition(call, message)) return;
  retireCall(id, bridge);
  forwardResult(call, message, bridge);
}

function matchesTransition(call, { transition, owner }) {
  return transition === undefined || (transition === true && owner === call.client.owner);
}

function forwardResult(call, message, bridge) {
  const { connection, owner } = call.client;
  const errorDetails = readToolFailure(message.errorDetails);
  const reply = fitToolReply({ id: call.requestId, result: message.result, error: message.error, errorDetails });
  if (message.transition !== true) return response(connection, reply);
  connection.write(encodeMessage(reply), (error) => {
    if (!error) bridge.post({ type: 'result-forwarded', id: message.id, owner });
  });
}

function receiveReady({ version }, { state, bridge, close, note }) {
  if (version !== bridgeVersion) {
    note.write(version);
    return close();
  }
  note.clear();
  state.ready = true;
  bridge.post({ type: 'ready-confirmed', version: bridgeVersion });
}

function receiveNativeMessage(message, context) {
  const { clients, bridge } = context;
  if (message?.type === 'ready') return receiveReady(message, context);
  if (message?.type === 'session-stop') closeClient(clients, message, bridge);
  if (message?.type === 'result' || message?.type === 'checkpoint') receiveNativeReply(message, bridge);
  if (message?.type === 'approvals') holdDeadlines(message, bridge);
}

function receiveNativeTraffic(message, context) {
  const { clients, bridge, keychain } = context;
  // Key storage answers only the extension. Socket clients have no route to this stream.
  if (message?.type === 'secret') return void keychain.handle(message).then(bridge.post);
  if (message?.type === 'developer-event') {
    const event = developerEvent(message);
    if (event) clients.get(message.owner)?.notify(event);
    return;
  }
  receiveNativeMessage(message, context);
}

function closeClient(clients, { owner }, bridge) {
  const client = clients.get(owner);
  if (!client) return;
  for (const id of client.requests.values()) retireCall(id, bridge);
  client.end({ type: 'unavailable', error: 'This browser session was stopped.' });
}

/** @returns {Promise<void>} */
function listenOnce(server, socket) {
  return new Promise((resolve, reject) => {
    function onListening() {
      server.off('error', onError);
      resolve();
    }

    function onError(error) {
      server.off('listening', onListening);
      reject(error);
    }

    server.once('listening', onListening);
    server.once('error', onError);
    server.listen(socket);
  });
}

async function statSocket(path) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** @returns {Promise<'live' | 'stale' | 'missing'>} */
function probeSocket(path, confirmListener) {
  return new Promise((resolve) => {
    const probe = net.createConnection(path);

    function finish(result) {
      probe.off('connect', onConnect);
      probe.off('error', onError);
      probe.destroy();
      resolve(result);
    }

    function onConnect() {
      confirmListener();
      finish('live');
    }

    function onError(error) {
      if (error.code === 'ECONNREFUSED') finish('stale');
      else if (error.code === 'ENOENT') finish('missing');
      else finish('live');
    }

    // A reset can arrive while the probe is closing.
    probe.on('error', () => {});
    probe.once('error', onError);
    probe.once('connect', onConnect);
  });
}

function sameSocket(before, after) {
  return after?.isSocket() && after.dev === before.dev && after.ino === before.ino && after.ctimeNs === before.ctimeNs;
}

async function reclaimStaleSocket(path, confirmListener) {
  const before = await statSocket(path);
  if (!before) return 'retry';
  if (!before.isSocket()) throw new Error(`The path ${path} exists and is not a companion socket.`);

  const result = await probeSocket(path, confirmListener);
  if (result === 'live') return 'live';
  if (result === 'missing') return 'retry';

  // A different process may have replaced the path since the refused connection.
  if (!sameSocket(before, await statSocket(path))) return 'live';
  try {
    await unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return 'retry';
}

async function listen(server, socket, close) {
  try {
    await listenOnce(server, socket);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    // Only a successful connection confirms a listener for the CLI diagnostic.
    const result = await reclaimStaleSocket(socket, () => {
      error.companionListening = true;
    });
    if (result === 'live') throw error;
    await listenOnce(server, socket);
  }
  server.on('error', close);
  try { await chmod(socket, 0o600); } catch (error) { close(); throw error; }
}

function bindNativeStreams(input, output, { close, onMessage }) {
  // The browser can close either pipe while the socket is being opened.
  if (input.destroyed || input.readableEnded || output.destroyed || output.writableEnded) return close();
  input.once('end', close);
  input.once('close', close);
  output.on('error', close);
  output.once('close', close);
  readMessages(input, { native: true, onError: close, onMessage });
}

/**
 * @typedef {object} CompanionEndpointOptions
 * @property {import('node:stream').Readable} [input]
 * @property {import('node:stream').Writable} [output]
 * @property {string} [profile]
 * @property {string} [browser]
 * @property {string} [socketDirectory]
 * @property {string} [socket]
 */

// `browser` is an install target. Its engine decides which tool calls are valid.
/**
 * @param {CompanionEndpointOptions & {
 *   open?: Parameters<typeof sendFiles>[1]['open'],
 *   keychain?: ReturnType<typeof createKeychain>,
 *   onClose?: () => void,
 *   now?: () => number,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout,
 * }} [options]
 */
export async function startCompanion({ input = process.stdin, output = process.stdout, profile, browser = 'chrome',
  socketDirectory, socket = socketPath(profile, socketDirectory, browser), onClose = () => {},
  now = () => performance.now(), setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout, open,
  keychain = createKeychain() } = {}) {
  const platform = targetPlatform(browser);
  await verifyDirectory(socket);
  const clients = new Map();
  const state = { ready: false, connections: new Set() };
  let closed = false;
  const post = (message) => closed || response(output, message, true);
  // Waiting for the browser to drain stdout keeps a large file from piling up in memory.
  const send = async (message, signal) => {
    if (!post(message)) await once(output, 'drain', { signal });
  };
  const bridge = { platform, pending: new Map(), post, send, open, now, setTimer, clearTimer };

  const server = net.createServer(bindClients(state, clients, bridge));

  function close() {
    if (closed) return;
    closed = true;
    for (const id of bridge.pending.keys()) retireCall(id, bridge);
    for (const connection of state.connections) connection.destroy();
    server.close(onClose);
  }

  await listen(server, socket, close);
  bindNativeStreams(input, output, {
    close,
    onMessage: (message) => receiveNativeTraffic(message, { state, clients, bridge, close, keychain, note: versionNote(socket) }),
  });
  post({ type: 'hello', version: bridgeVersion, confirmsReady: true, keychain: keychain.available });
  return { close };
}
