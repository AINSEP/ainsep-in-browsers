import { clip, encodedSize } from '../core/bounded-text.js';
import { acquireDebugger } from './debugger-lease.js';
import { verifyDocument } from '../core/scoped-document.js';

// Keep recent history on a busy page while bounding the memory a long-shared tab can hold.
const maxEntries = 1000;
// Long enough for a typical message with its stack trace.
const maxTextLength = 2000;
// Data and tracking URLs can be very long. Their start identifies them.
const maxUrlLength = 1000;
// The companion repeats each result as text and as structured content in one 256 KiB MCP message.
const maxReplyBytes = 64 * 1024;
// Default to a recent slice of history so routine reads fit alongside other tool results.
const defaultLimit = 100;
// Chrome reports network times in seconds.
const millisecondsPerSecond = 1000;
const stoppedMessage = 'Console and network tracking stopped for this tab. Call the tool again to restart it.';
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
    startedAt,
    contexts: new Map(),
    requests: new Map(),
    console: { entries: [], discarded: 0 },
    network: { entries: [], discarded: 0 },
    latestConsole: -Infinity,
    replayCutoff: -Infinity,
  };
}

function append(buffer, entry) {
  buffer.entries.push(entry);
  if (buffer.entries.length > maxEntries) {
    buffer.entries.shift();
    buffer.discarded++;
  }
}

function location(url, lineNumber) {
  return {
    ...(url && { url: clip(url, maxUrlLength) }),
    // Chrome counts lines from zero. DevTools shows them from one.
    ...(Number.isInteger(lineNumber) && { line: lineNumber + 1 }),
  };
}

function argumentText(argument) {
  if (Object.hasOwn(argument, 'value')) return String(argument.value);
  return argument.unserializableValue ?? argument.description ?? argument.type;
}

function consoleEntry(event) {
  const frame = event.stackTrace?.callFrames?.[0];
  return {
    level: consoleLevels.get(event.type) ?? 'other',
    text: clip((event.args ?? []).map(argumentText).join(' '), maxTextLength),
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
  append(state.console, { origin: context.origin, ...entry });
}

function exceptionThrown(state, { exceptionDetails: details = {}, timestamp }) {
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
  const origin = originOf(event.documentURL);
  const url = event.request?.url;
  if (!origin || !url) return;
  const entry = {
    origin,
    url: clip(url, maxUrlLength),
    method: event.request.method ?? 'GET',
    type: event.type ?? 'Other',
  };
  state.requests.set(event.requestId, { entry, startedAt: event.timestamp });
  // Requests that never finish, such as long polls, must not keep the map growing.
  if (state.requests.size > maxEntries) state.requests.delete(state.requests.keys().next().value);
  append(state.network, entry);
}

function requestFailed(state, event) {
  const request = finish(state, event.requestId, event.timestamp);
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
  'Runtime.consoleAPICalled': (state, event) => recordConsole(state, event.executionContextId, consoleEntry(event)),
  'Runtime.exceptionThrown': exceptionThrown,
  'Runtime.exceptionRevoked': exceptionRevoked,
  'Network.requestWillBeSent': requestStarted,
  'Network.responseReceived': (state, event) => {
    const request = state.requests.get(event.requestId);
    if (request) respond(request, event.response);
  },
  'Network.loadingFinished': (state, event) => finish(state, event.requestId, event.timestamp),
  'Network.loadingFailed': requestFailed,
};

function entryFilter({ kind, pattern, urlPattern, onlyErrors }) {
  if (kind === 'network') return (entry) => !urlPattern || entry.url.includes(urlPattern);
  // The protocol validated the pattern. Matching ignores case like the DevTools console filter.
  const expression = pattern && new RegExp(pattern, 'i');
  return (entry) => (!onlyErrors || entry.level === 'error') && (!expression || expression.test(entry.text));
}

function newestEntries(matches, limit) {
  const entries = [];
  let bytes = 0;
  for (let index = matches.length - 1; index >= 0 && entries.length < limit; index--) {
    const entry = { ...matches[index] };
    // Every match has the origin the caller asked for, so the reply leaves it out.
    delete entry.origin;
    delete entry.exceptionSource;
    bytes += encodedSize(entry);
    if (bytes > maxReplyBytes) break;
    entries.push(entry);
  }
  return entries.reverse();
}

function trackingResult(state) {
  return { tracking: true, startedAt: state.startedAt };
}

async function releaseConsoleObjects({ send }) {
  try {
    await send('Runtime.releaseObjectGroup', { objectGroup: 'console' });
  } catch {
    // Chrome can detach before it processes the release.
  }
}

function cleanupLog(state, { send, shared }) {
  if (!shared) return;
  return Promise.all([
    state.enablingRuntime && send('Runtime.disable'),
    state.enablingNetwork && send('Network.disable'),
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
  const state = createState(now());
  const listener = (debuggee, method, params) => {
    if (debuggee.tabId === tabId && !debuggee.sessionId && Object.hasOwn(handlers, method)) {
      handlers[method](state, params ?? {});
    }
  };
  const forget = () => {
    api.debugger.onEvent.removeListener(listener);
    if (logs.get(tabId) === state) logs.delete(tabId);
  };
  // Forward aborts while opening the log. A running tracker belongs to the tab grant.
  const opening = new AbortController();
  const cancelled = Promise.withResolvers();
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
    logs.set(tabId, state);
    api.debugger.onEvent.addListener(listener);
    await Promise.race([enableLog(state, target), cancelled.promise]);
    state.lease.check();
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
  if (!state) throw new Error(stoppedMessage);
  // The tracker copies text as events arrive, so the remote console objects can be released on every read.
  void releaseConsoleObjects(state.lease);
  const { origin, kind, limit = defaultLimit, clear } = query;
  const buffer = state[kind];
  const keep = entryFilter(query);
  const matches = buffer.entries.filter((entry) => entry.origin === origin && keep(entry));
  const entries = newestEntries(matches, limit);
  const { discarded } = buffer;
  if (clear) {
    buffer.entries = [];
    buffer.discarded = 0;
  }
  return {
    ...trackingResult(state),
    entries,
    total: matches.length,
    truncated: entries.length < matches.length,
    ...(discarded && { discarded }),
  };
}

export function createPageLog(api, options = {}) {
  const { now = Date.now } = options;
  const logs = new Map();
  return {
    start: (target) => startLog(api, logs, { target, now }),
    read: (tabId, query) => readLog(logs.get(tabId), query),
    async stop(tabId) {
      await logs.get(tabId)?.lease.close();
    },
    tracking: (tabId) => logs.has(tabId),
  };
}
