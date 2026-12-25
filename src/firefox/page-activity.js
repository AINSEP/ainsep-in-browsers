import { createActivity, readActivity, trackingResult } from '../core/activity-log.js';
import { createRouteRules } from '../core/network-routes.js';
import { networkPageTracking, retainedRequests } from '../core/network-records.js';
import { createConsoleFeed, safeConsoleText, safeConsoleUrl } from '../core/console-feed.js';
import { clip } from '../core/bounded-text.js';
import { hookPageConsole, relayPageConsole } from '../core/page/console-hook.js';
import { verifyDocument } from '../core/scoped-document.js';
import { watchRequests } from './request-log.js';

// The page dispatches each console entry under this event name, and the relay forwards it with this type.
const eventName = 'ainsep-console-entry';
const messageType = 'ainsep-console-entry';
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
async function hookConsole(api, target, state) {
  const options = { target, injectImmediately: true };
  await api.scripting.executeScript({ ...options, func: relayPageConsole, args: [eventName, messageType] });
  if (!observers.get(api).get(target.tabId)?.has(state)) return;
  await api.scripting.executeScript({ ...options, world: 'MAIN', func: hookPageConsole, args: [eventName, true] });
}

// The page supplies these fields, so keep only the expected types.
function consoleEntry(entry, now) {
  const { level, exception, text = '', url, line, timestamp } = entry ?? {};
  return {
    level: levels.has(level) ? level : 'other',
    ...(exception === true && { exception: true }),
    text: safeConsoleText(text),
    ...(typeof url === 'string' && url && { url: clip(safeConsoleUrl(url), maxUrlLength) }),
    ...(Number.isInteger(line) && { line }),
    timestamp: Number.isFinite(timestamp) ? timestamp : now(),
  };
}

function receive(api, logs, { message, sender, now }) {
  if (message?.type !== messageType || sender.id !== api.runtime.id || sender.frameId !== 0) return;
  const state = logs.get(sender.tab?.id);
  const origin = originOf(sender.url);
  if (state && origin) state.feed.append({ origin, ...consoleEntry(message.entry, now) });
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
    return api.scripting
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
  const { tabId, documentId, getFrames, signal } = target;
  signal?.throwIfAborted();
  if (logs.has(tabId)) return trackingResult(logs.get(tabId));
  await verifyDocument(getFrames, target);
  signal?.throwIfAborted();
  if (logs.has(tabId)) return trackingResult(logs.get(tabId));
  const activity = createActivity(now());
  const newId = target.newId ?? (() => crypto.randomUUID());
  /** @type {ReturnType<typeof createActivity> & {requests: Map<string, object>, newId: () => string, page: () => object, navigation: (event: object) => void, feed: ReturnType<typeof createConsoleFeed>, routes?: ReturnType<typeof createRouteRules>, detailed: boolean, unwatch?: () => void, hooks: Set<Promise<void>>}} */
  const state = {
    ...activity,
    requests: new Map(),
    feed: createConsoleFeed(activity.console, newId),
    newId,
    ...networkPageTracking(newId, { url: target.href, startedAt: activity.startedAt, now, buffer: activity.network }),
    detailed: false,
    hooks: new Set(),
  };
  listen();
  logs.set(tabId, state);
  try {
    state.unwatch = watchRequests(api, { tabId, state });
    retainHook(api, tabId, state);
    await hookConsole(api, { tabId, documentIds: [documentId] }, state);
    await verifyDocument(getFrames, target);
  } catch (error) {
    await stop(tabId, state);
    throw error;
  }
  return trackingResult(state);
}

function activityReads(logs) {
  return {
    read(tabId, query) {
      const state = logs.get(tabId);
      if (state && (query.capture || query.detail)) state.detailed = true;
      const result = readActivity(state, query);
      if (query.cursor) return { ...result, ...state.feed.cursor(query.after === undefined ? undefined : result) };
      return result;
    },
    async openNetworkRoutes({ tabId, signal, newId }) {
      signal.throwIfAborted();
      const state = logs.get(tabId);
      state.detailed = true;
      const rules = createRouteRules(newId);
      state.routes = rules;
      return () => {
        rules.clear();
        if (state.routes === rules) state.routes = undefined;
      };
    },
    networkRoutes: (tabId) => logs.get(tabId)?.routes,
    consoleFeed: (tabId) => logs.get(tabId)?.feed,
    networkRecords(tabId, query) {
      const state = logs.get(tabId);
      state.detailed = true;
      return retainedRequests(state, query);
    },
  };
}

/** @param {{now?: () => number, routeNavigation?: boolean}} options */
export function createPageActivity(api, options = {}) {
  const { now = Date.now, routeNavigation = false } = options;
  const logs = new Map();
  const onMessage = (message, sender) => receive(api, logs, { message, sender, now });
  // Hook each later page of a tracked tab as early as Firefox allows. Pages without host access fail quietly.
  const onCommitted = (event) => {
    const { tabId, frameId } = event;
    if (frameId !== 0) return;
    const state = logs.get(tabId);
    if (!state) return;
    state.navigation(event);
    const hook = hookConsole(api, { tabId, frameIds: [0] }, state).catch(() => {});
    state.hooks.add(hook);
    void hook.then(() => state.hooks.delete(hook));
  };
  function listen() {
    if (logs.size) return;
    api.runtime.onMessage.addListener(onMessage);
    if (!routeNavigation) api.webNavigation.onCommitted.addListener(onCommitted);
  }
  async function stop(tabId, state) {
    if (!state || logs.get(tabId) !== state) return;
    logs.delete(tabId);
    state.unwatch?.();
    if (!logs.size) {
      api.runtime.onMessage.removeListener(onMessage);
      if (!routeNavigation) api.webNavigation.onCommitted.removeListener(onCommitted);
    }
    // Finish any queued reinjection before the last owner removes the page hook.
    await Promise.all(state.hooks);
    await releaseHook(api, tabId, state);
  }
  return {
    navigationCommitted: onCommitted,
    start: (target) => startLog(api, logs, { target, now, listen, stop }),
    ...activityReads(logs),
    stop(tabId) {
      return stop(tabId, logs.get(tabId));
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
