import { withDebugger } from './debugger-lease.js';
import { verifyDocument } from '../core/scoped-document.js';

const maxEvents = 2000;
const maxDetailEntries = 24;
const maxElapsedMs = 60_000;
const maxSourcePosition = 1_000_000;
const httpMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const resourceTypes = new Set([
  'Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'TextTrack', 'XHR', 'Fetch', 'Prefetch',
  'EventSource', 'WebSocket', 'Manifest', 'SignedExchange', 'Ping', 'CSPViolationReport', 'Preflight', 'FedCM',
]);
const consoleTypes = new Map([
  ['assert', 'error'], ['error', 'error'], ['warning', 'warning'], ['log', 'log'], ['debug', 'debug'], ['info', 'info'],
]);
const relevant = new Set([
  'Runtime.executionContextCreated', 'Runtime.executionContextDestroyed', 'Runtime.executionContextsCleared',
  'Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Network.requestWillBeSent', 'Network.responseReceived',
  'Network.loadingFailed', 'Network.loadingFinished',
]);

function originOf(value) {
  try { return new URL(value).origin; } catch { return null; }
}

function sameOriginFrames(root, origin) {
  const frames = new Map();
  const pending = root ? [root] : [];
  while (pending.length) {
    const node = pending.pop();
    const { id, loaderId, url } = node.frame;
    if (originOf(url) !== origin) continue;
    frames.set(id, loaderId);
    pending.push(...(node.childFrames ?? []));
  }
  return frames;
}

function delay(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      signal.removeEventListener('abort', cancel);
      resolve();
    }
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
}

function increment(counts, key) { counts[key] = (counts[key] ?? 0) + 1; }

function elapsedMs(start, end, scale = 1) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.min(Math.round((end - start) * scale), maxElapsedMs);
}

function sourcePosition(source, origin) {
  const position = {};
  if (originOf(source?.url) !== origin) return position;
  for (const [key, value] of [['line', source.lineNumber], ['column', source.columnNumber]]) {
    if (Number.isInteger(value) && value >= 0 && value <= maxSourcePosition) position[key] = value;
  }
  return position;
}

function createDetailRecorder(detail) {
  return function keep(kind, entry) {
    if (detail[kind].length >= maxDetailEntries) {
      detail.truncated = true;
      return undefined;
    }
    detail[kind].push(entry);
    return entry;
  };
}

function bindConsoleEvents(contexts, { rootId, origin, startedAt, detail, keep, console }) {
  function observeConsole(level, event, { contextId, source }) {
    if (detail && contexts.get(contextId) === rootId) {
      keep('console', { level, elapsedMs: elapsedMs(startedAt, event.timestamp), ...sourcePosition(source, origin) });
    }
  }

  function isDuringSample(event) {
    return !(event.timestamp < startedAt || !Number.isFinite(event.timestamp));
  }

  function consoleCalled(event) {
    if (!isDuringSample(event) || !contexts.has(event.executionContextId)) return;
    const level = consoleTypes.get(event.type) ?? 'other';
    increment(console.levels, level);
    observeConsole(level, event, { contextId: event.executionContextId, source: event.stackTrace?.callFrames?.[0] });
  }

  function exceptionThrown(event) {
    const exception = event.exceptionDetails;
    if (!isDuringSample(event) || !contexts.has(exception?.executionContextId)) return;
    console.uncaughtExceptions++;
    observeConsole('error', event, { contextId: exception.executionContextId, source: exception });
  }

  return { consoleCalled, exceptionThrown };
}

/**
 * @param {object} sample
 * @param {Map<string, string>} sample.frames
 * @param {string} sample.rootId
 * @param {string} sample.origin
 * @param {number} sample.startedAt
 * @param {object | undefined} sample.detail
 * @param {ReturnType<typeof createDetailRecorder>} sample.keep
 * @param {{levels: Record<string, number>, uncaughtExceptions: number}} sample.console
 */
function bindRuntimeEvents({ frames, origin, ...options }) {
  const contexts = new Map();
  const { consoleCalled, exceptionThrown } = bindConsoleEvents(contexts, { origin, ...options });
  return function receiveRuntime(method, event) {
    switch (method) {
      case 'Runtime.executionContextCreated': {
        const context = event.context;
        if (context?.auxData?.isDefault && frames.has(context.auxData.frameId) && originOf(context.origin) === origin) {
          contexts.set(context.id, context.auxData.frameId);
        }
        break;
      }
      case 'Runtime.executionContextDestroyed':
        contexts.delete(event.executionContextId);
        break;
      case 'Runtime.executionContextsCleared':
        contexts.clear();
        break;
      case 'Runtime.consoleAPICalled':
        consoleCalled(event);
        break;
      case 'Runtime.exceptionThrown':
        exceptionThrown(event);
        break;
    }
  };
}

function finishRequest(request, outcome, timestamp) {
  if (!request?.entry) return;
  request.entry.outcome = outcome;
  const elapsed = elapsedMs(request.timestamp, timestamp, 1000);
  if (elapsed !== undefined) request.entry.elapsedMs = elapsed;
}

function failRequest(requests, network, event) {
  finishRequest(requests.get(event.requestId), 'failed', event.timestamp);
  if (requests.delete(event.requestId)) {
    increment(network.failures, event.canceled ? 'canceled' : event.corsErrorStatus ? 'cors' : event.blockedReason ? 'blocked' : 'network');
  }
}

function bindNetworkEvents({ frames, rootId, origin, detail, keep, network, requests }) {
  function status(value, entry) {
    if (!Number.isInteger(value) || value < 100 || value > 599) return;
    increment(network.responseClasses, `${Math.floor(value / 100)}xx`);
    if (value >= 400) network.httpErrors++;
    if (entry) entry.status = value;
  }

  function recordRedirect(previous, event) {
    if (!previous || !event.redirectResponse) return;
    network.redirects++;
    if (originOf(event.redirectResponse.url) === origin) status(event.redirectResponse.status, previous.entry);
    finishRequest(previous, 'redirected', event.timestamp);
  }

  function requestStarted(event) {
    const previous = requests.get(event.requestId);
    requests.delete(event.requestId);
    recordRedirect(previous, event);
    if (!frames.has(event.frameId) || frames.get(event.frameId) !== event.loaderId || originOf(event.request?.url) !== origin) return;
    const method = httpMethods.has(event.request.method) ? event.request.method : 'OTHER';
    const resourceType = resourceTypes.has(event.type) ? event.type : 'Other';
    const entry = detail && event.frameId === rootId ? keep('network', { method, resourceType, outcome: 'pending' }) : undefined;
    requests.set(event.requestId, { responded: false, entry, timestamp: event.timestamp });
    network.requests++;
    increment(network.methods, method);
    increment(network.resourceTypes, resourceType);
  }

  return function receiveNetwork(method, event) {
    switch (method) {
      case 'Network.requestWillBeSent':
        requestStarted(event);
        break;
      case 'Network.responseReceived': {
        const request = requests.get(event.requestId);
        if (request && !request.responded && originOf(event.response?.url) === origin) {
          status(event.response.status, request.entry);
          request.responded = true;
        }
        break;
      }
      case 'Network.loadingFailed':
        failRequest(requests, network, event);
        break;
      case 'Network.loadingFinished':
        finishRequest(requests.get(event.requestId), 'finished', event.timestamp);
        requests.delete(event.requestId);
        break;
    }
  };
}

function sample({ frames, rootId, origin, startedAt, includeDetail }) {
  const requests = new Map();
  const console = { levels: {}, uncaughtExceptions: 0 };
  const network = { requests: 0, redirects: 0, httpErrors: 0, methods: {}, resourceTypes: {}, responseClasses: {}, failures: {} };
  const detail = includeDetail ? { console: [], network: [], truncated: false } : undefined;
  let processed = 0;
  let truncated = false;

  const keep = createDetailRecorder(detail);
  const receiveRuntime = bindRuntimeEvents({ frames, rootId, origin, startedAt, detail, keep, console });
  const receiveNetwork = bindNetworkEvents({ frames, rootId, origin, detail, keep, network, requests });

  function receive(method, event = {}) {
    if (!relevant.has(method)) return;
    if (++processed > maxEvents) {
      truncated = true;
      return;
    }
    receiveRuntime(method, event);
    receiveNetwork(method, event);
  }
  return { receive, result: () => ({ console, network: { ...network, pending: requests.size }, truncated, ...(detail && { detail }) }) };
}

function cleanupDiagnostics({ shared, hasActiveLease, send }) {
  if (shared && !hasActiveLease('log')) return Promise.all([send('Runtime.disable'), send('Network.disable')]);
}

export async function collectDiagnostics(api, scope) {
  const { tabId, origin, signal, durationMs, detail } = scope;
  // Give delayed page events time to reach the listeners when no duration is supplied or the sample is very short.
  const duration = Number.isFinite(durationMs) ? Math.max(250, Math.trunc(durationMs)) : 1500;
  const { getFrames = (id) => api.webNavigation.getAllFrames({ tabId: id }) } = scope;
  await verifyDocument(getFrames, scope);
  // Console and network tracking can hold the same tab session, so join it as an operation.
  return withDebugger(api, { ...scope, kind: 'operation', cleanup: cleanupDiagnostics }, async ({ send, hasActiveLease }) => {
    await verifyDocument(getFrames, scope);
    const { frameTree } = await send('Page.getFrameTree');
    const frames = sameOriginFrames(frameTree, origin);
    if (!frames.size) throw new Error('The shared tab changed before diagnostics started.');
    const detached = new AbortController();
    const lifetime = signal ? AbortSignal.any([signal, detached.signal]) : detached.signal;
    const startedAt = Date.now();
    const { receive, result } = sample({ frames, rootId: frameTree.frame.id, origin, startedAt, includeDetail: detail === true });
    const onEvent = (source, method, params) => {
      if (source.tabId === tabId && !source.sessionId && !lifetime.aborted) receive(method, params);
    };
    const onDetach = (source) => {
      if (source.tabId === tabId) detached.abort(new Error('Chrome detached the debugger during diagnostics.'));
    };
    const onCommitted = (frame) => {
      if (frame.tabId === tabId && frame.frameId === 0 && frame.documentId !== scope.documentId) {
        detached.abort(new Error('The shared page changed during diagnostics.'));
      }
    };
    api.debugger.onEvent.addListener(onEvent);
    api.debugger.onDetach.addListener(onDetach);
    api.webNavigation.onCommitted.addListener(onCommitted);
    try {
      await verifyDocument(getFrames, scope);
      // Runtime.enable is a no-op when another lease already enabled it, so restart the domain to receive
      // the current execution contexts that same-origin filtering needs.
      await send('Runtime.disable');
      await send('Runtime.enable');
      // A log lease may already buffer response bodies. Reuse its domain settings while sampling.
      if (!hasActiveLease('log')) {
        await send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0, maxPostDataSize: 0 });
      }
      const samplingStarted = Date.now();
      while (Date.now() - samplingStarted < duration) {
        await delay(Math.min(200, Math.max(0, duration - (Date.now() - samplingStarted))), lifetime);
        await verifyDocument(getFrames, scope);
      }
      lifetime.throwIfAborted();
      return { sampledMilliseconds: Date.now() - samplingStarted, ...result() };
    } finally {
      api.debugger.onEvent.removeListener(onEvent);
      api.debugger.onDetach.removeListener(onDetach);
      api.webNavigation.onCommitted.removeListener(onCommitted);
    }
  });
}
