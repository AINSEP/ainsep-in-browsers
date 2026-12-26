import { hostNameWithAlias, validateProfileAlias } from '../protocol/profile.js';
import { bridgeVersion } from '../protocol/tools.js';
import { withBrowserDeadline } from './browser-deadline.js';
import { createNativeSecrets } from './native-secrets.js';
import { createNativeSessions } from './native-sessions.js';
import { createProfileChange } from './native-profile.js';
import { companionMismatch, companionNotInstalled, createNativeRetry } from './native-retry.js';
import { createProfileRollback } from './native-rollback.js';

const enabledKey = 'ainsep-companion-enabled';
const profileKey = 'ainsep-companion-profile';
// Bound a live native handshake before the background's ordinary idle window expires.
const handshakeTimeoutMs = 10_000;
const connecting = 'Connecting…';
const disconnected = 'Disconnected';

export function createNativeCompanion(ports, options = {}) {
  const state = { enabled: false, status: connecting, newerCompanion: false };
  const { onChange, setTimeout, clearTimeout } = options;
  const show = (message, newerCompanion = false) => {
    if (state.status === message && state.newerCompanion === newerCompanion) return;
    state.status = message;
    state.newerCompanion = newerCompanion;
    onChange();
  };
  const deadline = (promise, message) => withBrowserDeadline(promise, message, { setTimeout, clearTimeout });
  const { storage: { local }, capabilities } = ports;
  async function profile() {
    const settings = await deadline(local.get(profileKey), 'Companion profile storage did not respond.');
    return validateProfileAlias(settings[profileKey]);
  }
  const restoreProfile = (alias) =>
    deadline(local.set({ [profileKey]: alias }), 'Companion profile storage did not respond.');
  const report = (failed) => {
    state.profileFailure = failed;
    onChange();
  };
  const secrets = createNativeSecrets(() => state.status === 'Connected', options);
  const connection = createConnection(ports, {
    ...options,
    secrets,
    state,
    show,
    profile,
    restoreProfile,
    report,
    hostName: capabilities.nativeHostName,
  });
  const settings = createSettings(local, { state, connection, show, profile, onChange, deadline });
  return {
    ...settings,
    secrets,
    profile,
    stopClient: connection.stopClient,
    get enabled() { return state.enabled; },
    get status() { return state.status; },
    get newerCompanion() { return state.newerCompanion; },
    get profileFailure() { return state.profileFailure; },
  };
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
        state.profileFailure = undefined;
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
  const { state, show, profile, hostName, secrets, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout } = options;
  let port, generation = 0, opening = false, handshakeTimer, alias;
  const rollback = createProfileRollback({ restore: options.restoreProfile, report: options.report, retry, show });
  const isCurrent = (channel) => channel === port;
  const sessions = createNativeSessions({ capabilities: ports.capabilities, controller: options.controller, isCurrent, lost }, options);

  function clear(stopped = false) {
    generation++;
    opening = false;
    clearTimer(handshakeTimer);
    const previous = port;
    port = undefined;
    try { previous?.disconnect(); } catch { /* The port may already be closed. */ }
    secrets.detach();
    sessions.clear(stopped);
  }

  function lost(status = disconnected, newerCompanion = false) {
    const fallback = rollback.take();
    clear();
    if (fallback) {
      const startedAt = generation;
      return void rollback.revert(fallback, { open, isStale: () => startedAt !== generation });
    }
    retry.schedule(status, newerCompanion);
    show(status, newerCompanion);
  }

  const ready = () => markReady({ clearTimer, handshakeTimer, retry, show, rollback, alias });

  async function open() {
    if (!state.enabled || port || opening) return;
    const startedAt = generation;
    opening = true;
    show(connecting);
    try {
      const next = await profile();
      if (startedAt !== generation) return;
      alias = next;
      port = ports.nativeChannel.connect(hostNameWithAlias(hostName, next));
      bindNativeChannel(port, { isCurrent, lost, ready, state, sessions, secrets });
      handshakeTimer = setTimer(() => lost(), handshakeTimeoutMs);
    } catch {
      if (startedAt === generation) lost();
    } finally {
      if (startedAt === generation) opening = false;
    }
  }

  return connectionControls({ open, clear, retry, rollback, show }, (owner, afterReply) =>
    Boolean(port && sessions.stop(port, { owner, afterReply })),
  );
}

function connectionControls({ open, clear, retry, rollback, show }, stopClient) {
  return {
    open,
    stop() { rollback.cancel(); clear(); retry.clear(); },
    reconnect(change) { rollback.arm(change); clear(true); void open(); },
    stopClient,
    restore: (enabled) => restoreConnection({ enabled, show, open }, retry),
    matchesAlarm: retry.matches,
    onAlarm: (alarm) => retry.isPending(alarm) && open(),
  };
}

function markReady({ clearTimer, handshakeTimer, retry, show, rollback, alias }) {
  rollback.confirm(alias);
  clearTimer(handshakeTimer);
  retry.clear();
  show('Connected');
}

async function restoreConnection({ enabled, show, open }, retry) {
  const pending = await retry.restore();
  if (!enabled) {
    retry.clear();
    return show(disconnected);
  }
  if (pending) return show(pending.status, pending.newerCompanion);
  void open();
}

function bindNativeChannel(channel, { isCurrent, lost, ready, state, sessions, secrets }) {
  async function receive(message) {
    if (!isCurrent(channel)) return;
    if (message.type === 'hello') {
      if (message.version !== bridgeVersion) {
        // The companion does not connect on this; it uses our version to tell agents why no browser is there.
        channel.post({ type: 'ready', version: bridgeVersion });
        return lost(companionMismatch, message.version > bridgeVersion);
      }
      channel.post({ type: 'ready', version: bridgeVersion });
      secrets.attach(channel, message.keychain === true);
      if (!message.confirmsReady) ready();
      return;
    }
    if (message.type === 'ready-confirmed' && message.version === bridgeVersion) {
      ready();
      return;
    }
    if (message.type === 'result-forwarded') return sessions.forwarded(message);
    if (message.type === 'secret-result') return secrets.receive(message);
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
