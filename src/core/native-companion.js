import { hostNameWithAlias, validateProfileAlias } from '../protocol/profile.js';
import { toolErrorFields } from '../protocol/errors.js';
import { fitToolReply } from '../protocol/replies.js';
import { bridgeVersion } from '../protocol/tools.js';
import { withBrowserDeadline } from './browser-deadline.js';
import { createUploadStaging } from './native-uploads.js';
import { companionNotInstalled, createNativeRetry } from './native-retry.js';

const enabledKey = 'ainsep-companion-enabled';
const profileKey = 'ainsep-companion-profile';
// Bound a live native handshake before the background's ordinary idle window expires.
const handshakeTimeoutMs = 10_000;
const connecting = 'Connecting…';
const disconnected = 'Disconnected';

export function createNativeCompanion(ports, options = {}) {
  const state = { enabled: false, status: connecting };
  const { onChange, setTimeout, clearTimeout } = options;
  const show = (message) => {
    if (state.status === message) return;
    state.status = message;
    onChange();
  };
  const deadline = (promise, message) => withBrowserDeadline(promise, message, { setTimeout, clearTimeout });
  const { storage: { local }, capabilities } = ports;
  async function profile() {
    const settings = await deadline(local.get(profileKey), 'Companion profile storage did not respond.');
    return validateProfileAlias(settings[profileKey]);
  }
  const connection = createConnection(ports, { ...options, state, show, profile, hostName: capabilities.nativeHostName });
  const settings = createSettings(local, { state, connection, show, onChange, deadline });
  return { ...settings, profile, stopClient: connection.stopClient, get enabled() { return state.enabled; }, get status() { return state.status; } };
}

function createSettings(storage, { state, connection, show, onChange, deadline }) {
  let restoring;
  let unavailable = false;
  let settingsChange = Promise.resolve();

  function restore() {
    const readEnabled = () => storage.get(enabledKey);
    return restoring ??= deadline(Promise.resolve().then(readEnabled), 'Companion settings storage did not respond.').then((settings) => {
      // Older fresh profiles omit the key too. Only a saved Disconnect disables the default.
      unavailable = false;
      state.enabled = settings[enabledKey] !== false;
      return connection.restore(state.enabled);
    }).catch((error) => {
      restoring = undefined;
      unavailable = true;
      show(error.message);
    });
  }

  function change(update, explicit = false) {
    // An explicit connect or disconnect can replace an unreadable preference immediately.
    const result = settingsChange.then(() => explicit && unavailable ? undefined : restore()).then(update);
    settingsChange = result.catch(() => {});
    return result;
  }

  function setEnabled(value) {
    return change(async () => {
      if (!unavailable && state.enabled === value) return;
      await storage.set({ [enabledKey]: value });
      unavailable = false;
      restoring = Promise.resolve();
      state.enabled = value;
      if (value) {
        show(connecting);
        void connection.open();
      } else {
        connection.stop();
        show(disconnected);
      }
    }, true);
  }

  const setProfile = (value) => change(() => saveProfile({ storage, state, onChange }, value));

  return {
    restore,
    start: () => restore().then(connection.open),
    onAlarm: (alarm) => connection.matchesAlarm(alarm) && restore().then(() => connection.onAlarm(alarm)),
    setEnabled,
    setProfile,
  };
}

async function saveProfile({ storage, state, onChange }, value) {
  if (state.enabled) throw new Error('Disconnect the companion before changing its profile.');
  await storage.set({ [profileKey]: validateProfileAlias(value) });
  onChange();
}

function createConnection(ports, options) {
  const retry = createNativeRetry(ports.alarms);
  const { state, show, profile, hostName, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = options;
  const sessions = createSessions({ controller: options.controller, capabilities: ports.capabilities, lost });
  let port, generation = 0, opening = false, handshakeTimer;

  function clear() {
    generation++;
    opening = false;
    clearTimer(handshakeTimer);
    const previous = port;
    port = undefined;
    try { previous?.disconnect(); } catch { /* The port may already be closed. */ }
    sessions.clear();
  }

  function lost(status = disconnected) {
    clear();
    retry.schedule(status);
    show(status);
  }

  function ready() {
    clearTimer(handshakeTimer);
    retry.clear();
    show('Connected');
  }

  async function open() {
    if (!state.enabled || port || opening) return;
    const startedAt = generation;
    opening = true;
    show(connecting);
    try {
      const alias = await profile();
      if (startedAt !== generation) return;
      port = ports.nativeChannel.connect(hostNameWithAlias(hostName, alias));
      bindNativeChannel(port, { isCurrent: (channel) => channel === port, lost, ready, state, sessions });
      handshakeTimer = setTimer(() => lost(), handshakeTimeoutMs);
    } catch {
      if (startedAt === generation) lost();
    } finally {
      if (startedAt === generation) opening = false;
    }
  }

  return {
    open,
    stop() { clear(); retry.clear(); },
    stopClient: (owner) => port && sessions.stop(port, owner),
    restore: (enabled) => restoreConnection({ enabled, show, open }, retry),
    matchesAlarm: retry.matches,
    onAlarm: (alarm) => retry.isPending(alarm) && open(),
  };
}

async function restoreConnection({ enabled, show, open }, retry) {
  const pendingStatus = await retry.restore();
  if (!enabled) {
    retry.clear();
    return show(disconnected);
  }
  if (pendingStatus) return show(pendingStatus);
  void open();
}

function bindNativeChannel(channel, { isCurrent, lost, ready, state, sessions }) {
  async function receive(message) {
    if (!isCurrent(channel)) return;
    if (message.type === 'hello') {
      if (message.version !== bridgeVersion) return lost('Companion version mismatch');
      channel.post({ type: 'ready', version: bridgeVersion });
      if (!message.confirmsReady) ready();
      return;
    }
    if (message.type === 'ready-confirmed' && message.version === bridgeVersion) {
      ready();
      return;
    }
    if (state.status !== 'Connected' || typeof message.owner !== 'string') return;
    return sessions.receive(channel, message, isCurrent);
  }
  channel.onClose((error) => {
    if (isCurrent(channel)) lost(error === companionNotInstalled ? error : undefined);
  });
  channel.onMessage((message) => {
    receive(message).catch(() => {
      if (isCurrent(channel)) lost();
    });
  });
}

function checkpointPoster(channel, message, { signal, isCurrent, lost }) {
  return (progress, entry) => {
    if (signal.aborted || !isCurrent(channel)) return;
    try {
      channel.post({ type: 'checkpoint', id: message.id, owner: message.owner, progress, entries: [entry] });
    } catch {
      if (isCurrent(channel)) lost();
    }
  };
}

function createSessions({ controller, capabilities, lost }) {
  const owners = new Set();
  const calls = new Map();
  const uploads = createUploadStaging();
  let sessionNumber = 0;

  function start(channel, owner, { owner: id, label }) {
    try {
      const generic = `MCP session ${++sessionNumber}`;
      controller.connect(owner, typeof label === 'string' && label.trim() || generic);
      owners.add(owner);
    } catch {
      channel.post({ type: 'session-rejected', owner: id });
    }
  }

  function clear() {
    for (const { call } of calls.values()) call.abort();
    calls.clear();
    uploads.clear();
    for (const owner of owners) controller.disconnect(owner);
    owners.clear();
  }

  function end(owner, options) {
    if (!owners.delete(owner)) return false;
    controller.disconnect(owner, options);
    uploads.dropOwner(owner.slice('agent:'.length));
    abortOwnerCalls(calls, owner);
    return true;
  }

  function stop(channel, owner) {
    if (!end(owner, { stopped: true })) return;
    try {
      channel.post({ type: 'session-stop', owner: owner.slice('agent:'.length) });
    } catch {
      lost();
    }
  }

  function receive(channel, message, isCurrent) {
    const owner = `agent:${message.owner}`;
    if (message.type === 'session-start') return start(channel, owner, message);
    if (!owners.has(owner)) return;
    uploads.receive(message);
    if (message.type === 'session-end') end(owner);
    if (message.type === 'cancel') cancelSessionCall(message.id, owner, { calls, uploads });
    if (message.type === 'call' && typeof message.id === 'string' && !calls.has(message.id)) {
      return runCall(channel, message, { owner, isCurrent, uploads, calls, controller, capabilities, lost });
    }
  }

  return { clear, receive, stop };
}

function abortOwnerCalls(calls, owner) {
  for (const [id, entry] of calls) {
    if (entry.owner !== owner) continue;
    calls.delete(id);
    entry.call.abort();
  }
}

function cancelSessionCall(id, owner, { calls, uploads }) {
  const pending = calls.get(id);
  if (pending && pending.owner !== owner) return;
  pending?.call.abort();
  uploads.drop(id);
}

async function runCall(channel, message, { owner, isCurrent, uploads, calls, controller, capabilities, lost }) {
  const call = new AbortController();
  const entry = { owner, call };
  calls.set(message.id, entry);
  const { signal } = call;
  const checkpoint = checkpointPoster(channel, message, { signal, isCurrent, lost });
  let reply;
  try {
    const upload = uploads.take(message.id, message.owner);
    const args = capabilities.validateCall(message.name, message.args);
    reply = { result: await controller.call(owner, message.name, { args, signal, checkpoint, upload }) };
  } catch (error) {
    reply = toolErrorFields(error);
  }
  // A stopped session must not reply into a socket the companion is already closing.
  if (calls.get(message.id) !== entry) return;
  calls.delete(message.id);
  channel.post(fitToolReply({ type: 'result', id: message.id, ...reply }));
}
