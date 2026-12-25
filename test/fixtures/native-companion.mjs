import { EventEmitter } from 'node:events';
import { createNativeCompanion } from '../../src/core/native-companion.js';
import { createChromePorts } from '../../src/chrome/ports.js';
import { createFirefoxPorts } from '../../src/firefox/ports.js';

function alarmFixture(alarms) {
  return {
    async create(name, schedule) {
      alarms.set(name, { name, ...schedule });
    },
    async get(name) {
      return alarms.get(name);
    },
    async clear(name) {
      alarms.delete(name);
    },
  };
}

export function setup(
  initial = {},
  {
    platform = 'chrome',
    get,
    set,
    open,
    post,
    rejectSession = false,
    controller: controllerOverride,
    alarms = new Map(),
    alarmApi = alarmFixture(alarms),
  } = {},
) {
  const events = new EventEmitter();
  const settings = { ...initial };
  const sessions = new Map();
  const ended = [];
  const ports = [];
  const changes = [];
  const calls = [];
  let finishCall;
  let reportCheckpoint;
  const buildPorts = platform === 'firefox' ? createFirefoxPorts : createChromePorts;
  const fakeApi = {
    runtime: {
      get lastError() {
        return ports.at(-1)?.error;
      },
      connectNative(name) {
        open?.();
        const listeners = new EventEmitter();
        const messages = [];
        const port = {
          name,
          messages,
          disconnected: false,
          onDisconnect: { addListener: (listener) => listeners.on('disconnect', listener) },
          onMessage: { addListener: (listener) => listeners.on('message', listener) },
          receive: (message) => listeners.emit('message', message),
          postMessage(message) {
            post?.(message);
            messages.push(message);
          },
          disconnect: () => {
            port.disconnected = true;
            listeners.emit('disconnect');
          },
        };
        ports.push(port);
        events.emit('port', port);
        return port;
      },
    },
    alarms: alarmApi,
    storage: {
      local: {
        get: get ?? (async (name) => ({ [name]: settings[name] })),
        set: async (values) => {
          await set?.(values);
          Object.assign(settings, values);
        },
      },
    },
  };
  const { storage, nativeChannel, capabilities, alarms: alarmPort } = buildPorts(fakeApi);
  const native = createNativeCompanion(
    {
      storage,
      nativeChannel,
      capabilities,
      alarms: alarmPort,
    },
    {
      onChange: () => changes.push(native.status),
      controller: controllerOverride ?? {
        connect: (owner, label) => {
          if (rejectSession) throw new Error('Too many sessions');
          sessions.set(owner, label);
        },
        disconnect(owner, { stopped = false } = {}) {
          if (sessions.delete(owner)) ended.push({ owner, stopped });
        },
        call(owner, name, { args, signal, checkpoint, upload } = {}) {
          calls.push({ owner, name, args, ...(upload && { upload }) });
          return new Promise((resolve) => {
            signal.addEventListener('abort', () => events.emit('abort'));
            finishCall = resolve;
            reportCheckpoint = checkpoint;
          });
        },
      },
    },
  );
  return {
    native,
    settings,
    sessions,
    ended,
    events,
    ports,
    changes,
    calls,
    alarms,
    complete: (result) => finishCall(result),
    checkpoint: (entries) => reportCheckpoint(entries.length, entries.at(-1)),
  };
}
