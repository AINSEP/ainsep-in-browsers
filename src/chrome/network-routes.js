import { artifactFile } from '../core/file-export.js';
import { appliedRoute, canReplaceBody, createRouteRules, responseHeaders } from '../core/network-routes.js';
import { acquireDebugger } from './debugger-lease.js';

const childTypes = ['iframe', 'worker'];
const fetchPatterns = [{ requestStage: 'Request' }, { requestStage: 'Response' }];

function routeCommand(event, rules, active) {
  if (!active || !event.request) return undefined;
  const { method, url } = event.request;
  const type = String(event.resourceType).toLowerCase();
  const rule = rules.match({ method, url, type });
  if (!rule) return undefined;
  if (event.responseErrorReason) return undefined;
  if (event.responseStatusCode !== undefined) {
    return rule.action === 'replaceBody' && canReplaceBody(method, event.responseStatusCode) ? rule : undefined;
  }
  return rule.action === 'replaceBody' ? undefined : rule;
}

function fulfillParams(event, rule) {
  const { request, requestId, responseStatusCode, responseStatusText, responseHeaders: upstream = [] } = event;
  const { status, statusText, headers, bytes } = rule.response;
  const responseCode = responseStatusCode ?? status;
  const responsePhrase = responseStatusCode === undefined ? statusText : responseStatusText;
  const body = canReplaceBody(request.method, responseCode) ? artifactFile({ chunks: [bytes] }).data : '';
  return {
    requestId,
    responseCode,
    responsePhrase,
    responseHeaders: responseHeaders(upstream, headers),
    body,
  };
}

function deliver(send, event, rule) {
  const { requestId } = event;
  if (!rule) return send('Fetch.continueRequest', { requestId });
  if (rule.action === 'block') return send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
  return send('Fetch.fulfillRequest', fulfillParams(event, rule));
}

function errorMessage(error) {
  return String(error?.message ?? error);
}

function fetchUnavailable(error) {
  // Dedicated workers can lack the Fetch domain, so Chrome rejects Fetch commands as not found.
  return /wasn't found|domain not found|method not found/i.test(errorMessage(error));
}

function fetchDisabled(error) {
  // A request paused right as Fetch.disable runs can fail once Chrome turns the domain off.
  return /Fetch domain is not enabled/i.test(errorMessage(error));
}

function requestGone(target, event, error) {
  if (!target.attached() || event.responseErrorReason || event.failed) return true;
  const message = errorMessage(error);
  // Chrome reports disposed Fetch IDs separately from invalid response parameters.
  if (/\bInvalid InterceptionId\b/i.test(message)) return true;
  // Flat child sessions can disappear before their detached event reaches the extension.
  return Boolean(
    target.sessionId && /session with given id not found|no session with given id|target closed/i.test(message),
  );
}

async function decide(target, { event, applied }, rule) {
  try {
    await deliver(target.send, event, rule);
  } catch (error) {
    if (requestGone(target, event, error)) return;
    if (!rule) throw error;
    try {
      await deliver(target.send, event, undefined);
    } catch (failure) {
      if (!requestGone(target, event, failure)) throw failure;
    }
    return;
  }
  if (rule) applied(appliedRoute(rule, event.responseStatusCode ?? rule.response?.status));
}

// Retry failed teardown after giving Chrome time to finish a renderer transition.
const retryMs = 100;
// Let a replacement grant proceed while the old dispatcher keeps paused requests moving during recovery.
const teardownGraceMs = 3000;

async function turnOff(target, { recover, noteFailure }) {
  while (target.attached()) {
    try {
      await target.send('Fetch.disable');
      return;
    } catch (error) {
      if (requestGone(target, {}, error)) return;
      noteFailure(error);
      await recover();
      if (target.attached()) await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

function watchPaused(target, { signal, rules, applied }, interrupt) {
  let active = true;
  const paused = new Map();
  const unlisten = target.listen((method, event) => {
    if (method === 'Network.loadingFailed') {
      for (const request of paused.values()) if (request.networkId === event.requestId) request.failed = true;
    }
    if (method !== 'Fetch.requestPaused') return;
    const stage = event.responseStatusCode !== undefined || Boolean(event.responseErrorReason);
    const key = `${event.requestId}:${stage}`;
    if (paused.has(key)) return;
    const request = { ...event };
    paused.set(key, request);
    const rule = routeCommand(event, rules, active && !signal.aborted);
    const attach = rule && applied(event.networkId);
    void decide(target, { event: request, applied: attach }, rule).then(() => paused.delete(key), interrupt);
  });
  return {
    passThrough: () => {
      active = false;
    },
    close() {
      paused.clear();
      unlisten();
    },
  };
}

async function finishClose(target, { ready, recovery, listener }, failedDecision) {
  let needsDisable = true;
  try {
    await ready;
  } catch (error) {
    needsDisable = !fetchUnavailable(error);
  }
  if (failedDecision && target.attached()) await recovery.recover();
  if (needsDisable) await turnOff(target, recovery);
  listener.close();
}

function intercept(target, options, recovery) {
  let closing;
  const listener = watchPaused(target, options, (error) => {
    if (fetchDisabled(error) && closing) return;
    recovery.noteFailure(error);
    void close(true);
    recovery.interrupt();
  });
  const ready = Promise.resolve().then(() => target.send('Fetch.enable', { patterns: fetchPatterns }));
  function close(failedDecision = false) {
    listener.passThrough();
    // Keep continuing requests until Fetch is disabled or this target is gone.
    return (closing ??= finishClose(target, { ready, recovery, listener }, failedDecision));
  }
  return { ready, close };
}

function reportRecovery(lease, report) {
  let lastFailure;
  return {
    async recover() {
      try {
        const kinds = await lease.recover();
        report?.(kinds);
      } catch (error) {
        lastFailure = error;
      }
    },
    noteFailure: (error) => {
      lastFailure = error;
    },
    blockUntilClean: () =>
      lease.blockAcquisition(lastFailure ?? new Error('Chrome is still restoring intercepted requests.')),
  };
}

function finishWithinGrace(cleanup, timedOut) {
  let timer;
  const waiting = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut();
      resolve(undefined);
    }, teardownGraceMs);
  });
  return Promise.race([cleanup, waiting]).finally(() => clearTimeout(timer));
}

function attachInterceptors(lease, options, recovery) {
  const { apply } = options;
  const root = intercept(lease, { ...options, applied: (requestId) => apply(undefined, requestId) }, recovery);
  const children = lease.watchTargets(childTypes, (target) => {
    const applied = (requestId) => apply(target.sessionId, requestId);
    const observer = intercept(target, { ...options, applied }, recovery);
    void observer.ready.catch(() => observer.close());
    return observer.close;
  });
  return { root, children };
}

export async function openChromeRoutes(api, { tabId, signal, newId, apply, forgotten, report }) {
  const rules = createRouteRules(newId);
  const onClose = () => {
    rules.clear();
    forgotten();
  };
  const lease = await acquireDebugger(api, { tabId, kind: 'routes', onClose });
  const recovery = reportRecovery(lease, report);
  const { root, children } = attachInterceptors(lease, { signal, rules, apply }, { ...recovery, interrupt });
  let closing;
  function interrupt() {
    report?.(['routes']);
    void dispose();
  }
  function dispose() {
    return (closing ??= finishWithinGrace(cleanup(), recovery.blockUntilClean));
  }
  async function cleanup() {
    onClose();
    await Promise.allSettled([root.close(), children.release()]);
    lease.blockAcquisition(undefined);
    await lease.close();
  }
  try {
    await Promise.all([root.ready, children.ready]);
    signal.throwIfAborted();
    lease.check();
    return { rules, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
