import { metadataNetworkSettings } from './debugger-domains.js';
import { withDebugger } from './debugger-lease.js';
import { verifyDocument } from '../core/scoped-document.js';

// A busy page raises thousands of events a second. These only bound the work of one sample.
const maxEvents = 100_000;
// Details of this many console and network events each still fit one reply.
const maxDetailEntries = 1000;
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
  return Math.round((end - start) * scale);
}

function sourcePosition(source, origin) {
  const position = {};
  if (originOf(source?.url) !== origin) return position;
  for (const [key, value] of [['line', source.lineNumber], ['column', source.columnNumber]]) {
    if (Number.isInteger(value) && value >= 0) position[key] = value;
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

function bindConsoleEvents(contexts, { frames, rootId, origin, startedAt, detail, keep, console }) {
  function frameFor(contextId, timestamp) {
    if (!Number.isFinite(timestamp) || timestamp < startedAt) return;
    const context = contexts.byId(contextId);
    if (!context?.auxData?.isDefault || originOf(context.origin) !== origin) return;
    const { frameId } = context.auxData;
    if (frames.has(frameId)) return frameId;
  }

  function observeConsole(level, event, source) {
    if (detail) {
      keep('console', { level, elapsedMs: elapsedMs(startedAt, event.timestamp), ...sourcePosition(source, origin) });
    }
  }

  function consoleCalled(event) {
    const frameId = frameFor(event.executionContextId, event.timestamp);
    if (frameId === undefined) return;
    const level = consoleTypes.get(event.type) ?? 'other';
    increment(console.levels, level);
    if (frameId === rootId) observeConsole(level, event, event.stackTrace?.callFrames?.[0]);
  }

  function exceptionThrown(event) {
    const exception = event.exceptionDetails;
    const frameId = frameFor(exception?.executionContextId, event.timestamp);
    if (frameId === undefined) return;
    console.uncaughtExceptions++;
    if (frameId === rootId) observeConsole('error', event, exception);
  }

  return function receiveRuntime(method, event) {
    if (method === 'Runtime.consoleAPICalled') consoleCalled(event);
    if (method === 'Runtime.exceptionThrown') exceptionThrown(event);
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

function sample(contexts, { frames, rootId, origin, startedAt, includeDetail }) {
  const requests = new Map();
  const console = { levels: {}, uncaughtExceptions: 0 };
  const network = { requests: 0, redirects: 0, httpErrors: 0, methods: {}, resourceTypes: {}, responseClasses: {}, failures: {} };
  const detail = includeDetail ? { console: [], network: [], truncated: false } : undefined;
  let processed = 0;
  let truncated = false;

  const keep = createDetailRecorder(detail);
  const receiveRuntime = bindConsoleEvents(contexts, { frames, rootId, origin, startedAt, detail, keep, console });
  const receiveNetwork = bindNetworkEvents({ frames, rootId, origin, detail, keep, network, requests });

  function receive(method, event) {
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

async function readSample(api, lease, { scope, getFrames, duration, lifetime }) {
  const { tabId, origin, detail } = scope;
  await verifyDocument(getFrames, scope);
  const { frameTree } = await lease.send('Page.getFrameTree');
  const frames = sameOriginFrames(frameTree, origin);
  if (!frames.size) throw new Error('The shared tab changed before diagnostics started.');
  const startedAt = Date.now();
  const { receive, result } = sample(lease.contexts, { frames, rootId: frameTree.frame.id, origin, startedAt, includeDetail: detail === true });
  const unlisten = lease.listen((method, params) => {
    if (!lifetime.signal.aborted) receive(method, params);
  });
  const onCommitted = (frame) => {
    if (frame.tabId === tabId && frame.frameId === 0 && frame.documentId !== scope.documentId) {
      lifetime.abort(new Error('The shared page changed during diagnostics.'));
    }
  };
  api.webNavigation.onCommitted.addListener(onCommitted);
  try {
    await verifyDocument(getFrames, scope);
    await lease.acquireDomain('Runtime').ready;
    await lease.acquireDomain('Network', metadataNetworkSettings).ready;
    const samplingStarted = Date.now();
    while (Date.now() - samplingStarted < duration) {
      // Check the document periodically while still finishing close to the requested sample duration.
      await delay(Math.min(200, Math.max(0, duration - (Date.now() - samplingStarted))), lifetime.signal);
      await verifyDocument(getFrames, scope);
    }
    lifetime.signal.throwIfAborted();
    return { sampledMilliseconds: Date.now() - samplingStarted, ...result() };
  } finally {
    unlisten();
    api.webNavigation.onCommitted.removeListener(onCommitted);
  }
}

export async function collectDiagnostics(api, scope) {
  const { signal, durationMs } = scope;
  // Give delayed page events time to reach the listeners when no duration is supplied or the sample is very short.
  const duration = Number.isFinite(durationMs) ? Math.max(250, Math.trunc(durationMs)) : 1500;
  const { getFrames = (id) => api.webNavigation.getAllFrames({ tabId: id }) } = scope;
  await verifyDocument(getFrames, scope);
  const lifetime = new AbortController();
  const onClose = () => lifetime.abort(signal?.reason ?? new Error('Chrome detached the debugger during diagnostics.'));
  return withDebugger(api, { ...scope, kind: 'operation', onClose }, (lease) =>
    readSample(api, lease, { scope, getFrames, duration, lifetime }),
  );
}
