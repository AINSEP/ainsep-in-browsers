import { append, createActivity, readActivity, trackingResult } from '../core/activity-log.js';
import { clip } from '../core/bounded-text.js';
import { hookPageConsole, relayPageConsole } from '../core/page/console-hook.js';
import { verifyDocument } from '../core/scoped-document.js';
import { watchRequests } from './request-log.js';

// The page dispatches each console entry under this event name, and the relay forwards it with this type.
const eventName = 'ainsep-console-entry';
const messageType = 'ainsep-console-entry';
// Long enough for a typical message with its stack trace.
const maxTextLength = 2000;
// Script URLs can be very long. Their start identifies them.
const maxUrlLength = 1000;
const levels = new Set(['error', 'warning', 'log', 'info', 'debug', 'other']);

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

// Install the relay before the hook so the first entries reach the background. Both are idempotent, so a
// page that is hooked twice still reports each message once.
async function hookConsole(api, target) {
  const options = { target, injectImmediately: true };
  await api.scripting.executeScript({ ...options, func: relayPageConsole, args: [eventName, messageType] });
  if (!observers.get(api).has(target.tabId)) return;
  await api.scripting.executeScript({ ...options, world: 'MAIN', func: hookPageConsole, args: [eventName, true] });
}

// The page supplies these fields, so keep only the expected types.
function consoleEntry(entry, now) {
  const { level, exception, text = '', url, line, timestamp } = entry ?? {};
  return {
    level: levels.has(level) ? level : 'other',
    ...(exception === true && { exception: true }),
    text: clip(String(text), maxTextLength),
    ...(typeof url === 'string' && url && { url: clip(url, maxUrlLength) }),
    ...(Number.isInteger(line) && { line }),
    timestamp: Number.isFinite(timestamp) ? timestamp : now(),
  };
}

function receive(api, logs, { message, sender, now }) {
  if (message?.type !== messageType || sender.id !== api.runtime.id || sender.frameId !== 0) return;
  const state = logs.get(sender.tab?.id);
  const origin = originOf(sender.url);
  if (state && origin) append(state.console, { origin, ...consoleEntry(message.entry, now) });
}

const observers = new WeakMap();

function retainHook(api, tabId, state) {
  const tabs = observers.get(api) ?? new Map();
  observers.set(api, tabs);
  const owners = tabs.get(tabId) ?? new Set();
  owners.add(state);
  tabs.set(tabId, owners);
}

function releaseHook(api, tabId, state) {
  // A live log and a temporary diagnostic sampler can share the same page hook.
  const owners = observers.get(api)?.get(tabId);
  if (owners?.delete(state) && !owners.size) {
    observers.get(api).delete(tabId);
    void api.scripting
      .executeScript({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: hookPageConsole,
        args: [eventName, false],
      })
      .catch(() => {});
  }
}

async function startLog(api, logs, { target, now, listen, stop }) {
  const { tabId, documentId, getFrames } = target;
  if (logs.has(tabId)) return trackingResult(logs.get(tabId));
  await verifyDocument(getFrames, target);
  if (logs.has(tabId)) return trackingResult(logs.get(tabId));
  /** @type {ReturnType<typeof createActivity> & {requests: Map<number, object>, detailed: boolean, unwatch?: () => void}} */
  const state = { ...createActivity(now()), requests: new Map(), detailed: false };
  listen();
  logs.set(tabId, state);
  try {
    state.unwatch = watchRequests(api, { tabId, state });
    retainHook(api, tabId, state);
    await hookConsole(api, { tabId, documentIds: [documentId] });
    await verifyDocument(getFrames, target);
  } catch (error) {
    stop(tabId, state);
    throw error;
  }
  return trackingResult(state);
}

export function createPageActivity(api, options = {}) {
  const { now = Date.now } = options;
  const logs = new Map();
  const onMessage = (message, sender) => receive(api, logs, { message, sender, now });
  // Hook each later page of a tracked tab as early as Firefox allows. Pages without host access fail quietly.
  const onCommitted = ({ tabId, frameId }) => {
    if (frameId === 0 && logs.has(tabId)) void hookConsole(api, { tabId, frameIds: [0] }).catch(() => {});
  };
  function listen() {
    if (logs.size) return;
    api.runtime.onMessage.addListener(onMessage);
    api.webNavigation.onCommitted.addListener(onCommitted);
  }
  function stop(tabId, state) {
    if (logs.get(tabId) !== state) return;
    logs.delete(tabId);
    state.unwatch?.();
    releaseHook(api, tabId, state);
    if (logs.size) return;
    api.runtime.onMessage.removeListener(onMessage);
    api.webNavigation.onCommitted.removeListener(onCommitted);
  }
  return {
    start: (target) => startLog(api, logs, { target, now, listen, stop }),
    read(tabId, query) {
      const state = logs.get(tabId);
      if (state && query.detail) state.detailed = true;
      return readActivity(state, query);
    },
    async stop(tabId) {
      const state = logs.get(tabId);
      if (state) stop(tabId, state);
    },
    tracking: (tabId) => logs.has(tabId),
    snapshot(tabId, origin) {
      const { console, network } = logs.get(tabId);
      return {
        console: console.entries.filter((entry) => entry.origin === origin),
        network: network.entries.filter((entry) => entry.origin === origin),
        truncated: console.discarded > 0 || network.discarded > 0,
      };
    },
  };
}
