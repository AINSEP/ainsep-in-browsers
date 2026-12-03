import { profileNativeHostName, validateProfileAlias } from '../protocol/profile.js';
import { validatePlatformCall } from '../protocol/capabilities.js';
import { bridgeVersion } from '../protocol/tools.js';
import { withBrowserDeadline } from './browser-deadline.js';

const enabledKey = 'ainsep-companion-enabled';
const profileKey = 'ainsep-companion-profile';
const retryDelays = [500, 1500, 3500];
const handshakeTimeoutMs = 10_000;

export function createNativeCompanion(api, { platform, controller, onChange }) {
  const owners = new Set();
  const calls = new Map();
  let enabled = false;
  let status = 'Disconnected';
  let port;
  let generation = 0;
  let attempt = 0;
  let retryTimer;
  let handshakeTimer;
  let sessionNumber = 0;
  let restoring;
  let settingsChange = Promise.resolve();

  function show(message) {
    status = message;
    onChange();
  }

  async function profile() {
    const settings = await withBrowserDeadline(api.storage.local.get(profileKey), 'Companion profile storage did not respond.');
    return validateProfileAlias(settings[profileKey]);
  }

  function clearConnection() {
    generation++;
    clearTimeout(retryTimer);
    clearTimeout(handshakeTimer);
    const previous = port;
    port = undefined;
    try { previous?.disconnect(); } catch {}
    for (const call of calls.values()) call.abort();
    calls.clear();
    for (const owner of owners) controller.disconnect(owner);
    owners.clear();
  }

  function lost(message, retry = true) {
    clearConnection();
    const delay = retry && retryDelays[attempt++];
    if (!enabled || !delay) {
      show(message);
      return;
    }
    show('Reconnecting…');
    retryTimer = setTimeout(() => { void open(); }, delay);
  }

  function ready() {
    clearTimeout(handshakeTimer);
    attempt = 0;
    show('Connected');
  }

  async function receive(channel, message) {
    if (channel !== port) return;
    if (message.type === 'hello') {
      if (message.version !== bridgeVersion) return lost('Companion version mismatch', false);
      channel.postMessage({ type: 'ready', version: bridgeVersion });
      if (!message.confirmsReady) ready();
      return;
    }
    if (message.type === 'ready-confirmed' && message.version === bridgeVersion) {
      ready();
      return;
    }
    if (status !== 'Connected' || typeof message.owner !== 'string') return;
    const owner = `agent:${message.owner}`;
    if (message.type === 'session-start') {
      try {
        controller.connect(owner, `MCP session ${++sessionNumber}`);
        owners.add(owner);
      } catch {
        channel.postMessage({ type: 'session-rejected', owner: message.owner });
      }
    }
    if (message.type === 'session-end') {
      controller.disconnect(owner);
      owners.delete(owner);
    }
    if (message.type === 'cancel') calls.get(message.id)?.abort();
    if (message.type !== 'call' || typeof message.id !== 'string' || !owners.has(owner) || calls.has(message.id)) return;
    const call = new AbortController();
    calls.set(message.id, call);
    let reply;
    try {
      const args = validatePlatformCall(platform, message.name, message.args);
      reply = { result: await controller.call(owner, message.name, args, call.signal) };
    } catch (error) {
      reply = { error: error.message };
    } finally {
      if (calls.get(message.id) === call) calls.delete(message.id);
    }
    if (port === channel) channel.postMessage({ type: 'result', id: message.id, ...reply });
  }

  async function open() {
    const startedAt = generation;
    show('Connecting…');
    try {
      const alias = await profile();
      if (!enabled || startedAt !== generation) return;
      const channel = api.runtime.connectNative(profileNativeHostName(alias, platform));
      port = channel;
      channel.onDisconnect.addListener(() => {
        const error = platform === 'firefox' ? channel.error?.message : api.runtime.lastError?.message;
        if (channel === port) lost(error || 'Disconnected');
      });
      channel.onMessage.addListener((message) => {
        receive(channel, message).catch(() => {
          if (channel === port) lost('The native companion stopped responding.');
        });
      });
      handshakeTimer = setTimeout(() => lost('The native companion did not confirm the connection.'), handshakeTimeoutMs);
    } catch (error) {
      if (startedAt === generation) lost(error.message);
    }
  }

  function restore() {
    const readEnabled = () => api.storage.local.get(enabledKey);
    return restoring ??= withBrowserDeadline(Promise.resolve().then(readEnabled), 'Companion settings storage did not respond.').then((settings) => {
      enabled = settings[enabledKey] === true;
      if (enabled) void open();
    }).catch((error) => show(error.message));
  }

  function change(update) {
    const result = settingsChange.then(restore).then(update);
    settingsChange = result.catch(() => {});
    return result;
  }

  function setEnabled(value) {
    return change(async () => {
      if (enabled === value) return;
      if (value) {
        await api.storage.local.set({ [enabledKey]: true });
        enabled = true;
        attempt = 0;
        void open();
      } else {
        enabled = false;
        clearConnection();
        show('Disconnected');
        await api.storage.local.set({ [enabledKey]: false });
      }
    });
  }

  function setProfile(value) {
    return change(async () => {
      if (enabled) throw new Error('Disconnect the companion before changing its profile.');
      await api.storage.local.set({ [profileKey]: validateProfileAlias(value) });
      onChange();
    });
  }

  return { restore, profile, setEnabled, setProfile, get enabled() { return enabled; }, get status() { return status; } };
}
