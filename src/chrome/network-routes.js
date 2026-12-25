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

async function decide(event, { send, applied }, rule) {
  try {
    await deliver(send, event, rule);
  } catch {
    // Chrome can reject a fixture response after the page navigates or a child target goes away.
    if (!rule) throw new Error('Chrome did not continue the intercepted request.');
    await deliver(send, event, undefined);
    return;
  }
  if (rule) applied(appliedRoute(rule, event.responseStatusCode ?? rule.response?.status));
}

// Retry failed teardown after giving Chrome time to finish a renderer transition.
const retryMs = 100;

async function turnOff({ send, attached }, recover) {
  while (attached()) {
    try {
      await send('Fetch.disable');
      return;
    } catch {
      await recover().catch(() => {});
      if (attached()) await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

function intercept({ send, listen, attached }, { signal, rules, applied, recover }) {
  let active = true;
  let closing;
  const paused = new Set();
  const unlisten = listen((method, event) => {
    if (method !== 'Fetch.requestPaused') return;
    const stage = event.responseStatusCode !== undefined || Boolean(event.responseErrorReason);
    const key = `${event.requestId}:${stage}`;
    if (paused.has(key)) return;
    paused.add(key);
    const rule = routeCommand(event, rules, active && !signal.aborted);
    const attach = rule && applied(event.networkId);
    void decide(event, { send, applied: attach }, rule).then(
      () => paused.delete(key),
      () => close(true),
    );
  });
  const ready = Promise.resolve().then(() => send('Fetch.enable', { patterns: fetchPatterns }));
  function close(failedDecision = false) {
    active = false;
    // A closed route is pass-through until Fetch is disabled or the debugger is detached.
    return (closing ??= finishInterception({ ready, paused, unlisten }, { send, attached, recover, failedDecision }));
  }
  return { ready, close };
}

async function finishInterception({ ready, paused, unlisten }, { send, attached, recover, failedDecision }) {
  await ready.catch(() => {});
  if (failedDecision) await recover().catch(() => {});
  await turnOff({ send, attached }, recover);
  paused.clear();
  unlisten();
}

export async function openChromeRoutes(api, { tabId, signal, newId, apply, forgotten }) {
  const lease = await acquireDebugger(api, { tabId, kind: 'routes', onClose: forgotten });
  const rules = createRouteRules(newId);
  const applied = (requestId) => apply(undefined, requestId);
  const root = intercept(lease, { signal, rules, applied, recover: lease.recover });
  const children = lease.watchTargets(childTypes, (target) => {
    const applied = (requestId) => apply(target.sessionId, requestId);
    const observer = intercept(target, { signal, rules, applied, recover: lease.recover });
    void observer.ready.catch(() => observer.close());
    return observer.close;
  });
  async function dispose() {
    rules.clear();
    await Promise.allSettled([root.close(), children.release()]);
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
