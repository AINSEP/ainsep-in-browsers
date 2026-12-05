import { validateProfileAlias } from '../protocol/profile.js';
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

export function createNativeCompanion(ports, options = {}) {
  const state = { enabled: false, status: connecting };
  const { onChange, setTimeout, clearTimeout } = options;
  const show = (message) => {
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
  return { ...settings, profile, get enabled() { return state.enabled; }, get status() { return state.status; } };
}

function createSettings(storage, { state, connection, show, onChange, deadline }) {
  let restoring;
  let settingsChange = Promise.resolve();

  function restore() {
    const readEnabled = () => storage.get(enabledKey);
    return restoring ??= deadline(Promise.resolve().then(readEnabled), 'Companion settings storage did not respond.').then((settings) => {
      // Older fresh profiles omit the key too. Only a saved Disconnect disables the default.
      state.enabled = settings[enabledKey] !== false;
      return connection.restore(state.enabled);
    }).catch((error) => show(error.message));
  }

  function change(update) {
    const result = settingsChange.then(restore).then(update);
    settingsChange = result.catch(() => {});
    return result;
  }

  function setEnabled(value) {
    return change(async () => {
      if (state.enabled === value) return;
      if (value) {
        await storage.set({ [enabledKey]: true });
        state.enabled = true;
        show(connecting);
        void connection.open();
      } else {
        state.enabled = false;
        connection.stop();
        show('Disconnected');
        await storage.set({ [enabledKey]: false });
      }
    });
  }

  function setProfile(value) {
    return change(async () => {
      if (state.enabled) throw new Error('Disconnect the companion before changing its profile.');
      await storage.set({ [profileKey]: validateProfileAlias(value) });
      onChange();
    });
  }

  return {
    restore,
    start: () => restore().then(connection.open),
    onAlarm: (alarm) => connection.matchesAlarm(alarm) && restore().then(() => connection.onAlarm(alarm)),
    setEnabled,
    setProfile,
  };
}

function createConnection(ports, options) {
  const { nativeChannel, alarms } = ports;
  const retry = createNativeRetry(alarms);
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

  function lost(status = connecting) {
    clear();
    retry.schedule(status);
    show(status);
  }

  function ready() {
    clearTimer(handshakeTimer);
    retry.clear();
    show('Connected');
  }

  const isCurrent = (channel) => channel === port;

  async function open() {
    if (!state.enabled || port || opening) return;
    const startedAt = generation;
    opening = true;
    try {
      const alias = await profile();
      if (startedAt !== generation) return;
      port = nativeChannel.connect(alias ? `${hostName}.${alias}` : hostName);
      bindNativeChannel(port, { isCurrent, lost, ready, state, sessions });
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
    restore: (enabled) => restoreConnection({ enabled, show, open }, retry),
    matchesAlarm: retry.matches,
    onAlarm: (alarm) => retry.isPending(alarm) && open(),
  };
}

async function restoreConnection({ enabled, show, open }, retry) {
  const pendingStatus = await retry.restore();
  if (!enabled) {
    retry.clear();
    return show('Disconnected');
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
    for (const call of calls.values()) call.abort();
    calls.clear();
    uploads.clear();
    for (const owner of owners) controller.disconnect(owner);
    owners.clear();
  }

  function receive(channel, message, isCurrent) {
    const owner = `agent:${message.owner}`;
    uploads.receive(message);
    if (message.type === 'session-start') start(channel, owner, message);
    if (message.type === 'session-end') {
      controller.disconnect(owner);
      owners.delete(owner);
      uploads.dropOwner(message.owner);
    }
    if (message.type === 'cancel') {
      calls.get(message.id)?.abort();
      uploads.drop(message.id);
    }
    if (message.type === 'call' && typeof message.id === 'string' && owners.has(owner) && !calls.has(message.id)) {
      return runCall(channel, message, { owner, isCurrent, uploads, calls, controller, capabilities, lost });
    }
  }

  return { clear, receive };
}

async function runCall(channel, message, { owner, isCurrent, uploads, calls, controller, capabilities, lost }) {
  const call = new AbortController();
  calls.set(message.id, call);
  const { signal } = call;
  const checkpoint = checkpointPoster(channel, message, { signal, isCurrent, lost });
  let reply;
  try {
    const upload = uploads.take(message.id, message.owner);
    const args = capabilities.validateCall(message.name, message.args);
    reply = { result: await controller.call(owner, message.name, { args, signal, checkpoint, upload }) };
  } catch (error) {
    reply = { error: error.message };
  } finally {
    if (calls.get(message.id) === call) calls.delete(message.id);
  }
  if (isCurrent(channel)) channel.post(fitToolReply({ type: 'result', id: message.id, ...reply }));
}
