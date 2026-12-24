import { append, createActivity, maxEntries, readActivity, trackingResult } from '../core/activity-log.js';
import { unavailableBody } from '../core/network-details.js';
import { clip } from '../core/bounded-text.js';
import { consoleText, copyLoggedObjects, settleCopies } from './console-values.js';
import { acquireDebugger } from './debugger-lease.js';
import { verifyDocument } from '../core/scoped-document.js';
import { describeRequest, describeResponse, readResponseBody } from './network-details.js';

// Long enough for a typical message with its stack trace.
const maxTextLength = 2000;
// Data and tracking URLs can be very long. Their start identifies them.
const maxUrlLength = 1000;
// Chrome reports network times in seconds.
const millisecondsPerSecond = 1000;
const consoleLevels = new Map([
  ['assert', 'error'],
  ['error', 'error'],
  ['warning', 'warning'],
  ['log', 'log'],
  ['info', 'info'],
  ['debug', 'debug'],
]);

function originOf(value) {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function createState(startedAt) {
  return {
    ...createActivity(startedAt),
    contexts: new Map(),
    requests: new Map(),
    latestConsole: -Infinity,
    replayCutoff: -Infinity,
    detailed: false,
    childTargets: new Map(),
    copies: new Set(),
  };
}

function location(url, lineNumber) {
  return {
    ...(url && { url: clip(url, maxUrlLength) }),
    // Chrome counts lines from zero. DevTools shows them from one.
    ...(Number.isInteger(lineNumber) && { line: lineNumber + 1 }),
  };
}

function consoleEntry(event) {
  const frame = event.stackTrace?.callFrames?.[0];
  return {
    level: consoleLevels.get(event.type) ?? 'other',
    text: clip(consoleText(event.args ?? []), maxTextLength),
    ...location(frame?.url, frame?.lineNumber),
    timestamp: event.timestamp,
  };
}

// Runtime.enable replays the console messages Chrome stored since the page loaded. When the domain restarts
// for another debugger lease, those replays are older than the last recorded entry and are dropped.
function markReplay(state) {
  state.replayCutoff = state.latestConsole;
}

function contextCreated(state, { context }) {
  const origin = originOf(context?.origin);
  if (!context?.auxData?.isDefault || !origin) return;
  if (state.contexts.has(context.id)) markReplay(state);
  state.contexts.set(context.id, { origin, uniqueId: context.uniqueId });
}

function recordConsole(state, contextId, entry) {
  const context = state.contexts.get(contextId);
  if (!context || !Number.isFinite(entry.timestamp) || entry.timestamp <= state.replayCutoff) return;
  state.latestConsole = Math.max(state.latestConsole, entry.timestamp);
  const recorded = { origin: context.origin, ...entry };
  append(state.console, recorded);
  return recorded;
}

function consoleCalled(state, event) {
  const recorded = recordConsole(state, event.executionContextId, consoleEntry(event));
  if (!recorded) return;
  copyLoggedObjects({ copies: state.copies, send: state.lease.send }, event.args ?? [], (text) => {
    recorded.text = clip(text, maxTextLength);
  });
}

/**
 * @typedef {object} ExceptionDetails
 * @property {number} [executionContextId]
 * @property {number} [exceptionId]
 * @property {{description?: string}} [exception]
 * @property {string} [text]
 * @property {string} [url]
 * @property {number} [lineNumber]
 */

function exceptionThrown(
  state,
  /** @type {{exceptionDetails?: ExceptionDetails, timestamp: number}} */ { exceptionDetails: details = {}, timestamp },
) {
  const contextId = details.executionContextId;
  recordConsole(state, contextId, {
    level: 'error',
    exception: true,
    exceptionSource: { id: details.exceptionId, contextId, uniqueId: state.contexts.get(contextId)?.uniqueId },
    text: clip(details.exception?.description ?? details.text ?? 'Uncaught', maxTextLength),
    ...location(details.url, details.lineNumber),
    timestamp,
  });
}

function exceptionRevoked(state, { exceptionId }) {
  if (exceptionId === undefined) return;
  const { entries } = state.console;
  const index = entries.findLastIndex(({ exceptionSource }) => {
    if (exceptionSource?.id !== exceptionId) return false;
    // Exception IDs can be reused after a renderer swap. Match the live context that reported the exception.
    const context = state.contexts.get(exceptionSource.contextId);
    return context && context.uniqueId === exceptionSource.uniqueId;
  });
  if (index >= 0) entries.splice(index, 1);
}

function respond(request, response = {}) {
  const { entry } = request;
  if (Number.isInteger(response.status)) entry.status = response.status;
  if (response.statusText) entry.statusText = clip(String(response.statusText), maxUrlLength);
  if (response.mimeType) entry.mimeType = clip(String(response.mimeType), maxUrlLength);
  describeResponse(request, response);
}

function finish(state, requestId, timestamp) {
  const request = state.requests.get(requestId);
  state.requests.delete(requestId);
  const elapsed = (timestamp - request?.startedAt) * millisecondsPerSecond;
  if (elapsed >= 0) request.entry.durationMs = Math.round(elapsed);
  return request;
}

function requestStarted(state, event) {
  if (event.redirectResponse && state.requests.has(event.requestId)) {
    respond(state.requests.get(event.requestId), event.redirectResponse);
    finish(state, event.requestId, event.timestamp);
  }
  const origin = originOf(event.documentURL || state.targetUrl);
  const url = event.request?.url;
  if (!origin || !url) return;
  const entry = {
    origin,
    url: clip(url, maxUrlLength),
    method: event.request.method ?? 'GET',
    type: event.type ?? 'Other',
  };
  const request = { entry, startedAt: event.timestamp };
  describeRequest(state, request, event);
  state.requests.set(event.requestId, request);
  // Requests that never finish, such as long polls, must not keep the map growing.
  if (state.requests.size > maxEntries) state.requests.delete(state.requests.keys().next().value);
  append(state.network, entry);
}

function requestFailed(state, event) {
  const request = finish(state, event.requestId, event.timestamp);
  if (request?.entry.details?.responseBody) request.entry.details.responseBody = unavailableBody('request failed');
  if (request)
    request.entry.failed = event.canceled ? 'canceled' : clip(String(event.errorText ?? 'failed'), maxUrlLength);
}

const handlers = {
  'Runtime.executionContextCreated': contextCreated,
  'Runtime.executionContextDestroyed': (state, event) => state.contexts.delete(event.executionContextId),
  'Runtime.executionContextsCleared': (state) => {
    state.contexts.clear();
    markReplay(state);
  },
  'Runtime.consoleAPICalled': consoleCalled,
  'Runtime.exceptionThrown': exceptionThrown,
  'Runtime.exceptionRevoked': exceptionRevoked,
};

const networkHandlers = {
  'Network.requestWillBeSent': requestStarted,
  'Network.responseReceived': (state, event) => {
    const request = state.requests.get(event.requestId);
    if (request) respond(request, event.response);
  },
  'Network.loadingFinished': (state, event) => {
    const request = finish(state, event.requestId, event.timestamp);
    if (request?.entry.details) void readResponseBody(state.lease.send, request, event.requestId);
  },
  'Network.loadingFailed': requestFailed,
};

async function releaseConsoleObjects({ send }) {
  try {
    await send('Runtime.releaseObjectGroup', { objectGroup: 'console' });
  } catch {
    // Chrome can detach before it processes the release.
  }
}

const autoAttach = {
  autoAttach: true,
  flatten: true,
  waitForDebuggerOnStart: false,
  // Keep network capture in the shared tab, including its out-of-process frames and dedicated workers.
  filter: [{ type: 'iframe' }, { type: 'worker' }, { exclude: true }],
};

async function enableNetworkDetails(state) {
  if (state.enablingDetails) return state.enablingDetails;
  state.enablingDetails = (async () => {
    // Chrome applies its default body buffers when enabled without a size override.
    await state.lease.send('Network.enable');
    state.detailed = true;
    await state.lease.send('Target.setAutoAttach', autoAttach);
    state.detailsReady = true;
  })().catch((error) => {
    state.enablingDetails = undefined;
    throw error;
  });
  return state.enablingDetails;
}

async function attachNetworkChild(state, { sessionId, targetInfo }) {
  const send = (method, params) => state.lease.send(method, params, sessionId);
  state.childTargets.set(sessionId, {
    targetUrl: targetInfo?.url,
    network: state.network,
    requests: new Map(),
    detailed: true,
    lease: { send },
  });
  try {
    await send('Network.enable');
    await send('Target.setAutoAttach', autoAttach);
  } catch {
    // A frame or worker can exit before Chrome processes the enable commands.
    state.childTargets.delete(sessionId);
  }
}

function trackDebuggerEvent(state, { sessionId }, { method, params }) {
  const target = sessionId ? state.childTargets.get(sessionId) : state;
  if (!target) return;
  if (method === 'Target.attachedToTarget' && state.detailed) {
    void attachNetworkChild(state, params);
  } else if (method === 'Target.detachedFromTarget') {
    state.childTargets.delete(params.sessionId);
  } else if (Object.hasOwn(networkHandlers, method)) {
    networkHandlers[method](target, params);
  } else if (!sessionId && Object.hasOwn(handlers, method)) {
    handlers[method](state, params);
  }
}

function cleanupLog(state, { send, shared, hasActiveLease }) {
  if (!shared) return;
  const idle = !hasActiveLease('operation');
  return Promise.all([
    idle && state.enablingRuntime && send('Runtime.disable'),
    idle && state.enablingNetwork && send('Network.disable'),
    state.detailed && send('Target.setAutoAttach', { ...autoAttach, autoAttach: false }),
    state.enablingRuntime && releaseConsoleObjects({ send }),
  ]);
}

async function enableLog(state, target) {
  await verifyDocument(target.getFrames, target);
  const { send } = state.lease;
  // Restart Runtime so Chrome reports the current execution contexts even if another lease enabled it.
  await send('Runtime.disable');
  state.enablingRuntime = true;
  await send('Runtime.enable');
  state.enablingNetwork = true;
  // Tracking uses request metadata and does not need Chrome to keep bodies in memory.
  await send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 });
}

async function startLog(api, logs, { target, now }) {
  const { tabId, getFrames, signal } = target;
  signal?.throwIfAborted();
  const existing = logs.get(tabId);
  if (existing) return trackingResult(existing);
  await verifyDocument(getFrames, target);
  /** @type {ReturnType<typeof createState> & {lease?: Awaited<ReturnType<typeof acquireDebugger>>}} */
  const state = createState(now());
  const listener = (debuggee, method, params) => {
    if (debuggee.tabId === tabId) trackDebuggerEvent(state, debuggee, { method, params: params ?? {} });
  };
  const forget = () => {
    api.debugger.onEvent.removeListener(listener);
    if (logs.get(tabId) === state) logs.delete(tabId);
  };
  // Forward aborts while opening the log. A running tracker belongs to the tab grant.
  const opening = new AbortController();
  const cancelled = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
  const onAbort = () => {
    opening.abort(signal.reason);
    cancelled.resolve();
  };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    state.lease = await acquireDebugger(api, {
      tabId,
      kind: 'log',
      signal: opening.signal,
      onClose: forget,
      cleanup: (session) => cleanupLog(state, session),
    });
    state.lease.check();
    api.debugger.onEvent.addListener(listener);
    await Promise.race([enableLog(state, target), cancelled.promise]);
    state.lease.check();
    logs.set(tabId, state);
    return trackingResult(state);
  } catch (error) {
    await state.lease?.close();
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

function readLog(state, query) {
  if (query.kind === 'console' && state?.copies.size)
    return settleCopies(state.copies).then(() => readNow(state, query));
  return readNow(state, query);
}

function readNow(state, query) {
  // The tracker copies text as events arrive, so a read can release the console objects that no copy still needs.
  if (state?.copies.size === 0) void releaseConsoleObjects(state.lease);
  if (query.detail && state && !state.detailsReady) {
    return enableNetworkDetails(state).then(() => readActivity(state, query));
  }
  return readActivity(state, query);
}

// A tab owns one startup. Cancel its debugger work only when every waiting read has left.
async function joinStartup(startup, signal) {
  startup.waiters++;
  const cancelled = Promise.withResolvers();
  const leave = () => {
    if (--startup.waiters === 0) startup.controller.abort(signal.reason);
    else cancelled.reject(signal.reason);
  };
  signal?.addEventListener('abort', leave, { once: true });
  try {
    const result = await Promise.race([startup.ready, cancelled.promise]);
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener('abort', leave);
  }
}

export function createPageLog(api, options = {}) {
  const { now = Date.now } = options;
  const logs = new Map();
  const starting = new Map();
  return {
    async start(target) {
      const { tabId, signal } = target;
      signal?.throwIfAborted();
      // A new read can arrive after the last waiter cancelled but before debugger teardown finished.
      const previous = starting.get(tabId);
      if (previous?.controller.signal.aborted) {
        await previous.ready.catch(() => {});
        signal?.throwIfAborted();
      }
      if (!starting.has(tabId)) {
        const controller = new AbortController();
        const scope = { ...target, signal: controller.signal };
        const ready = startLog(api, logs, { target: scope, now }).finally(() => starting.delete(tabId));
        starting.set(tabId, { ready, controller, waiters: 0 });
      }
      return joinStartup(starting.get(tabId), signal);
    },
    read: (tabId, query) => readLog(logs.get(tabId), query),
    async stop(tabId) {
      if (starting.has(tabId)) await starting.get(tabId).ready;
      await logs.get(tabId)?.lease.close();
    },
    tracking: (tabId) => logs.has(tabId),
  };
}
