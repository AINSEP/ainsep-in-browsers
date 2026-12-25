import { hostNameWithAlias, validateProfileAlias } from '../protocol/profile.js';
import { bridgeVersion } from '../protocol/tools.js';
import { withBrowserDeadline } from './browser-deadline.js';
import { createNativeSessions } from './native-sessions.js';
import { createProfileChange } from './native-profile.js';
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
  const settings = createSettings(local, { state, connection, show, profile, onChange, deadline });
  return { ...settings, profile, stopClient: connection.stopClient, get enabled() { return state.enabled; }, get status() { return state.status; } };
}

function createSettings(storage, { state, connection, show, profile, onChange, deadline }) {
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
    let completion;
    const waitUntil = (promise) => { completion = promise; };
    const result = settingsChange.then(() => explicit && unavailable ? undefined : restore())
      .then(() => update(waitUntil));
    settingsChange = result.then(() => completion).catch(() => {});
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

  const setProfile = createProfileChange({ storage, profileKey, state, connection, profile, onChange, deadline }, change);

  return {
    restore,
    start: () => restore().then(connection.open),
    onAlarm: (alarm) => connection.matchesAlarm(alarm) && restore().then(() => connection.onAlarm(alarm)),
    setEnabled,
    setProfile,
  };
}

function createConnection(ports, options) {
  const retry = createNativeRetry(ports.alarms);
  const { state, show, profile, hostName, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = options;
  let port, generation = 0, opening = false, handshakeTimer;
  const isCurrent = (channel) => channel === port;
  const sessions = createNativeSessions({ capabilities: ports.capabilities, controller: options.controller, isCurrent, lost }, options);

  function clear(stopped = false) {
    generation++;
    opening = false;
    clearTimer(handshakeTimer);
    const previous = port;
    port = undefined;
    try { previous?.disconnect(); } catch { /* The port may already be closed. */ }
    sessions.clear(stopped);
  }

  function lost(status = disconnected) {
    clear();
    retry.schedule(status);
    show(status);
  }

  const ready = () => markReady({ clearTimer, handshakeTimer, retry, show });

  async function open() {
    if (!state.enabled || port || opening) return;
    const startedAt = generation;
    opening = true;
    show(connecting);
    try {
      const alias = await profile();
      if (startedAt !== generation) return;
      port = ports.nativeChannel.connect(hostNameWithAlias(hostName, alias));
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
    reconnect() { clear(true); void open(); },
    stopClient: (owner, afterReply) => Boolean(port && sessions.stop(port, { owner, afterReply })),
    restore: (enabled) => restoreConnection({ enabled, show, open }, retry),
    matchesAlarm: retry.matches,
    onAlarm: (alarm) => retry.isPending(alarm) && open(),
  };
}

function markReady({ clearTimer, handshakeTimer, retry, show }) {
  clearTimer(handshakeTimer);
  retry.clear();
  show('Connected');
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
    if (message.type === 'result-forwarded') return sessions.forwarded(message);
    if (state.status !== 'Connected' || typeof message.owner !== 'string') return;
    return sessions.receive(channel, message);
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
