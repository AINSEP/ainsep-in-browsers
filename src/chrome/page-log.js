import { createActivity, maxEntries, readActivity, trackingResult } from '../core/activity-log.js';
import { createConsoleFeed, safeConsoleText, safeConsoleUrl } from '../core/console-feed.js';
import { unavailableBody } from '../core/network-details.js';
import {
  networkPageTracking,
  recordHeaders,
  requestMetadata,
  retainedRequests,
  trackBody,
  trackRequest,
} from '../core/network-records.js';
import { addExtra, allowExtra, finishTiming, headerEntries, noteRedirect, responseTiming } from './network-events.js';
import { clip } from '../core/bounded-text.js';
import { consoleText, copyLoggedObjects, settleCopies } from './console-values.js';
import { metadataNetworkSettings } from './debugger-domains.js';
import { openWorkerLog } from './service-worker-log.js';
import { openLogpoints } from './logpoints.js';
import { openChromeRoutes } from './network-routes.js';
import { acquireDebugger } from './debugger-lease.js';
import { verifyDocument } from '../core/scoped-document.js';
import { describeRequest, describeResponse, readResponseBody } from './network-details.js';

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

function createState(startedAt, { newId, url, now }) {
  const activity = createActivity(startedAt);
  return {
    ...activity,
    feed: createConsoleFeed(activity.console, newId),
    ...networkPageTracking(newId, { url, startedAt, now, buffer: activity.network }),
    requests: new Map(),
    extraHeaders: new Map(),
    appliedRoutes: new Map(),
    networkChildren: new Map(),
    newId,
    latestConsole: -Infinity,
    replayCutoff: -Infinity,
    detailed: false,
    copies: new Set(),
  };
}

function location(url, lineNumber) {
  return {
    ...(url && { url: clip(safeConsoleUrl(url), maxUrlLength) }),
    // Chrome counts lines from zero. DevTools shows them from one.
    ...(Number.isInteger(lineNumber) && { line: lineNumber + 1 }),
  };
}

function consoleEntry(event) {
  const frame = event.stackTrace?.callFrames?.[0];
  return {
    level: consoleLevels.get(event.type) ?? 'other',
    text: safeConsoleText(consoleText(event.args ?? [])),
    ...location(frame?.url, frame?.lineNumber),
    timestamp: event.timestamp,
  };
}

// Chrome can replay saved console messages when a renderer reports its contexts again.
function markReplay(state) {
  state.replayCutoff = state.latestConsole;
}

function recordConsole(state, contextId, entry) {
  const context = state.lease.contexts.byId(contextId);
  const origin = context?.auxData?.isDefault && originOf(context.origin);
  if (!origin || !Number.isFinite(entry.timestamp) || entry.timestamp <= state.replayCutoff) return;
  state.latestConsole = Math.max(state.latestConsole, entry.timestamp);
  return { origin, ...entry };
}

function observedLogpoint(state, args) {
  const marker = state.feed.cursor().generation;
  const id = args[1]?.value;
  if (args[0]?.value === marker && state.logpoints?.has(id)) return id;
  return undefined;
}

function consoleCalled(state, event) {
  const args = event.args ?? [];
  const logpointId = observedLogpoint(state, args);
  const data = logpointId ? { ...event, args: args.slice(2) } : event;
  const recorded = recordConsole(state, event.executionContextId, consoleEntry(data));
  if (!recorded) return;
  if (logpointId) Object.assign(recorded, { source: 'logpoint', logpointId });
  const copy = copyLoggedObjects({ copies: state.copies, send: state.lease.send }, data.args ?? [], (text) => {
    recorded.text = safeConsoleText(text);
  });
  state.feed.append(recorded, copy && settleCopies(new Set([copy])));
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
  const recorded = recordConsole(state, contextId, {
    level: 'error',
    exception: true,
    exceptionSource: { id: details.exceptionId, contextId, uniqueId: state.lease.contexts.byId(contextId)?.uniqueId },
    text: safeConsoleText(details.exception?.description ?? details.text ?? 'Uncaught'),
    ...location(details.url, details.lineNumber),
    timestamp,
  });
  if (recorded) state.feed.append(recorded);
}

function exceptionRevoked(state, { exceptionId }) {
  if (exceptionId === undefined) return;
  const { entries } = state.console;
  const index = entries.findLastIndex(({ exceptionSource }) => {
    if (exceptionSource?.id !== exceptionId) return false;
    // Exception IDs can be reused after a renderer swap. Match the live context that reported the exception.
    const context = state.lease.contexts.byId(exceptionSource.contextId);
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
  if (response.headers) recordHeaders(entry, 'responseHeaders', headerEntries(response.headers));
  responseTiming(request, response);
}

function finish(state, requestId, timestamp) {
  const request = state.requests.get(requestId);
  state.requests.delete(requestId);
  const elapsed = (timestamp - request?.startedAt) * millisecondsPerSecond;
  if (elapsed >= 0) request.entry.durationMs = Math.round(elapsed);
  if (request) finishTiming(request, timestamp);
  return request;
}

function redirectRequest(state, event) {
  const previous = state.requests.get(event.requestId);
  if (!previous || !event.redirectResponse) return undefined;
  respond(previous, event.redirectResponse);
  noteRedirect(previous, event.redirectResponse);
  if (event.redirectHasExtraInfo) allowExtra(state, { requestId: event.requestId, entry: previous.entry });
  return finish(state, event.requestId, event.timestamp);
}

function isMainNavigation(rootFrameId, event) {
  return event.type === 'Document' && Boolean(rootFrameId) && event.frameId === rootFrameId;
}

function requestStarted(state, event) {
  const previous = redirectRequest(state, event);
  const origin = originOf(event.documentURL || state.targetUrl);
  const url = event.request?.url;
  if (!origin || !url) return;
  const entry = trackRequest(
    state,
    { origin, url, method: event.request.method ?? 'GET', type: event.type ?? 'Other' },
    {
      startedAt: event.wallTime === undefined ? state.startedAt : event.wallTime * millisecondsPerSecond,
      previous,
      navigation: isMainNavigation(state.rootFrameId, event),
    },
  );
  const request = { entry, startedAt: event.timestamp };
  if (event.request.headers) recordHeaders(entry, 'requestHeaders', headerEntries(event.request.headers));
  const pending = describeRequest(state, request, event);
  if (pending) trackBody(entry, pending);
  attachAppliedRoute(state, event.requestId, entry);
  state.requests.set(event.requestId, request);
  // Requests that never finish, such as long polls, must not keep the map growing.
  if (state.requests.size > maxEntries) state.requests.delete(state.requests.keys().next().value);
}

function attachAppliedRoute(state, requestId, entry) {
  const applied = state.appliedRoutes.get(requestId);
  if (!applied) return;
  entry.route = applied;
  state.appliedRoutes.delete(requestId);
}

function requestFailed(state, event) {
  const request = finish(state, event.requestId, event.timestamp);
  if (request?.entry.details?.responseBody) request.entry.details.responseBody = unavailableBody('request failed');
  if (request)
    request.entry.failed = event.canceled ? 'canceled' : clip(String(event.errorText ?? 'failed'), maxUrlLength);
}

const handlers = {
  'Runtime.executionContextCreated': (state, event, previous) => {
    if (previous && event.context.auxData?.isDefault && originOf(event.context.origin)) markReplay(state);
  },
  'Runtime.executionContextsCleared': markReplay,
  'Runtime.consoleAPICalled': consoleCalled,
  'Runtime.exceptionThrown': exceptionThrown,
  'Runtime.exceptionRevoked': exceptionRevoked,
};

const networkHandlers = {
  'Network.requestWillBeSent': requestStarted,
  'Network.responseReceived': (state, event) => {
    const request = state.requests.get(event.requestId);
    if (!request) return;
    respond(request, event.response);
    if (event.hasExtraInfo) allowExtra(state, { requestId: event.requestId, entry: request.entry });
  },
  'Network.requestWillBeSentExtraInfo': (state, event) => addExtra(state, 'request', event),
  'Network.responseReceivedExtraInfo': (state, event) => addExtra(state, 'response', event),
  'Network.loadingFinished': (state, event) => {
    const request = finish(state, event.requestId, event.timestamp);
    if (!request) return;
    const { entry } = request;
    requestMetadata(entry).transferBytes = event.encodedDataLength;
    if (entry.details) trackBody(entry, readResponseBody(state.lease.send, request, event.requestId));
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

const networkChildTypes = ['iframe', 'worker'];

function observeNetworkChild(state, child) {
  const { send, info, listen, domains } = child;
  const activity = {
    targetUrl: info.url,
    newId: state.newId,
    startedAt: state.startedAt,
    extraHeaders: new Map(),
    appliedRoutes: new Map(),
    network: state.network,
    requests: new Map(),
    detailed: true,
    lease: { send },
    page: state.page,
  };
  state.networkChildren.set(child.sessionId, activity);
  const unlisten = listen((method, params) => dispatch(networkHandlers, activity, { method, params }));
  const network = domains.hold('Network');
  // A frame or worker can exit before Chrome processes Network.enable.
  void network.ready.catch(unlisten);
  return async () => {
    unlisten();
    state.networkChildren.delete(child.sessionId);
    await network.release();
  };
}

async function startDetails(state) {
  const { lease } = state;
  const bodies = lease.acquireDomain('Network');
  state.bodies = bodies;
  try {
    await bodies.ready;
    if (state.stopping) throw new Error('Console and network tracking stopped for this tab.');
    state.detailed = true;
    const children = lease.watchTargets(networkChildTypes, (child) => observeNetworkChild(state, child));
    state.children = children;
    await children.ready;
    lease.check();
    state.detailsReady = true;
  } catch (error) {
    state.detailed = false;
    await Promise.allSettled([bodies.release(), state.children?.release()]);
    throw error;
  }
}

function enableNetworkDetails(state) {
  return (state.enablingDetails ??= startDetails(state).catch((error) => {
    state.enablingDetails = undefined;
    throw error;
  }));
}

function dispatch(handlersByMethod, state, event) {
  const { method, params, previous } = event;
  if (Object.hasOwn(handlersByMethod, method)) handlersByMethod[method](state, params, previous);
}

async function enableLog(state, target) {
  await verifyDocument(target.getFrames, target);
  state.unlisten = state.lease.listen((method, params, previous) => {
    dispatch(networkHandlers, state, { method, params });
    dispatch(handlers, state, { method, params, previous });
  });
  state.runtime = state.lease.acquireDomain('Runtime');
  await state.runtime.ready;
  const tree = await state.lease.send('Page.getFrameTree').catch(() => undefined);
  state.rootFrameId = tree?.frameTree?.frame?.id;
  // Tracking uses request metadata and does not need Chrome to keep bodies in memory.
  state.networkMetadata = state.lease.acquireDomain('Network', metadataNetworkSettings);
  await state.networkMetadata.ready;
}

async function stopLog(state) {
  state.stopping = true;
  try {
    await Promise.allSettled([
      Promise.resolve().then(() => state.unlisten()),
      Promise.resolve().then(() => state.closeLogpoints?.()),
      Promise.resolve().then(() => releaseConsoleObjects(state.lease)),
      Promise.resolve().then(() => state.children?.release()),
      Promise.resolve().then(() => closeWorkerLog(state)),
    ]);
    state.releasedConsole = true;
    await Promise.allSettled([
      Promise.resolve().then(() => state.networkMetadata.release()),
      Promise.resolve().then(() => state.bodies?.release()),
      Promise.resolve().then(() => state.runtime.release()),
    ]);
  } finally {
    await state.lease.close();
  }
}

async function startLog(api, logs, { target, now }) {
  const { tabId, getFrames, signal } = target;
  signal?.throwIfAborted();
  const existing = logs.get(tabId);
  if (existing) return trackingResult(existing);
  await verifyDocument(getFrames, target);
  const newId = target.newId ?? (() => crypto.randomUUID());
  /** @type {ReturnType<typeof createState> & {lease?: Awaited<ReturnType<typeof acquireDebugger>>, runtime?: object, releasedConsole?: boolean, getFrames?: Function, tabId?: number, readWorker?: Function}} */
  const state = Object.assign(createState(now(), { newId, url: target.href, now }), {
    getFrames,
    tabId,
    readWorker: target.readWorker,
  });
  // Forward aborts while opening the log. A running tracker belongs to the tab grant.
  const opening = new AbortController();
  const cancelled = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
  const forget = () => {
    if (logs.get(tabId) === state) logs.delete(tabId);
    cancelled.resolve();
  };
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
      cleanup: ({ send }) => {
        if (state.runtime && !state.releasedConsole) return releaseConsoleObjects({ send });
      },
    });
    state.lease.check();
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
  if ((query.capture || query.detail) && state && !state.detailsReady) {
    return enableNetworkDetails(state).then(() => logResult(state, query));
  }
  return logResult(state, query);
}

function logResult(state, query) {
  const result = readActivity(state, query);
  if (query.cursor) return { ...result, ...state.feed.cursor(query.after === undefined ? undefined : result) };
  if (query.detail && state.children?.partial()) return { ...result, childTargetCoverage: 'partial' };
  return result;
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

function recordApplied(target, requestId) {
  const captured = target?.requests.get(requestId)?.entry;
  return (rule) => {
    if (!target || !requestId) return;
    const entry = captured ?? target.requests.get(requestId)?.entry;
    if (entry) entry.route = rule;
    else {
      target.appliedRoutes.set(requestId, rule);
      // Chrome may omit Network events for an intercepted request.
      if (target.appliedRoutes.size > maxEntries) target.appliedRoutes.delete(target.appliedRoutes.keys().next().value);
    }
  };
}

async function attachRouting(api, state, target) {
  await enableNetworkDetails(state);
  let handle;
  const forget = () => {
    if (state.routes === handle) state.routes = undefined;
  };
  handle = await openChromeRoutes(api, {
    ...target,
    apply(sessionId, requestId) {
      const owner = sessionId ? state.networkChildren.get(sessionId) : state;
      return recordApplied(owner, requestId);
    },
    forgotten: forget,
  });
  state.routes = handle;
  return () => {
    forget();
    return handle.dispose();
  };
}

async function attachLogpoints(state, target) {
  const handle = await openLogpoints(state.lease, { ...target, marker: state.feed.cursor().generation });
  state.logpoints = handle.points;
  let closing;
  function dispose() {
    state.logpoints = undefined;
    return (closing ??= handle.dispose());
  }
  state.closeLogpoints = dispose;
  return { value: handle.points, dispose };
}

function eventFromWorker({ method, event, origin, child, workerId }) {
  const fields = { origin, source: 'service_worker', workerId, attribution: 'shared-worker' };
  const entry =
    method === 'Runtime.consoleAPICalled'
      ? consoleEntry(event)
      : {
          level: 'error',
          exception: true,
          text: safeConsoleText(
            event.exceptionDetails?.exception?.description ?? event.exceptionDetails?.text ?? 'Uncaught',
          ),
          timestamp: event.timestamp,
        };
  return { ...fields, ...location(child.info.url), ...entry };
}

function workerReporter(state, notice) {
  const { method, event, child } = notice;
  const entry = eventFromWorker(notice);
  const copy =
    method === 'Runtime.consoleAPICalled' &&
    copyLoggedObjects({ copies: state.copies, send: child.send }, event.args ?? [], (text) => {
      entry.text = safeConsoleText(text);
    });
  state.feed.append(entry, copy && settleCopies(new Set([copy])));
}

function openAssociatedWorkers(api, state) {
  const scope = { tabId: state.tabId, getFrames: state.getFrames, readWorker: state.readWorker };
  return openWorkerLog(api, state, { scope, report: (entry) => workerReporter(state, entry) });
}

async function startWorkerLog(api, state) {
  const opening = (state.enablingWorker ??= openAssociatedWorkers(api, state).catch((error) => {
    state.enablingWorker = undefined;
    throw error;
  }));
  const worker = await opening;
  if (state.stopping) throw new Error('Console tracking stopped before service worker observation started.');
  state.workerLog = worker;
  return worker.coverage();
}

async function closeWorkerLog(state) {
  const worker = await state.enablingWorker;
  await worker?.close();
}

function observeNavigation(state, event) {
  if (!state || event.frameId !== 0) return;
  state.navigation(event);
  state.workerLog?.changed();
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
    consoleFeed: (tabId) => logs.get(tabId)?.feed,
    navigationCommitted: (event) => observeNavigation(logs.get(event.tabId), event),
    startWorkerLog: (tabId) => startWorkerLog(api, logs.get(tabId)),
    openLogpoints: (target) => attachLogpoints(logs.get(target.tabId), target),
    logpoints: (tabId) => logs.get(tabId)?.logpoints,
    openNetworkRoutes: (target) => attachRouting(api, logs.get(target.tabId), target),
    networkRoutes: (tabId) => logs.get(tabId)?.routes?.rules,
    async networkRecords(tabId, query) {
      const state = logs.get(tabId);
      await enableNetworkDetails(state);
      return retainedRequests(state, query);
    },
    async stop(tabId) {
      const state = logs.get(tabId);
      if (!state) {
        const pending = starting.get(tabId);
        pending?.controller.abort(new Error('Console and network tracking stopped during startup.'));
        await pending?.ready.catch(() => {});
        return;
      }
      logs.delete(tabId);
      await stopLog(state);
    },
    tracking: (tabId) => logs.has(tabId),
  };
}
