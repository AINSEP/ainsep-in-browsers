import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { maxLogReplyBytes } from '../activity-log.js';
import { artifactBytes, requireUsableArtifact } from '../file-export.js';
import { canReplaceBody } from '../network-routes.js';
import { serializeHar } from '../har.js';
import { activityScope, startActivityLog } from './devtools.js';
import { reportRouteInterruption } from './developer-interruptions.js';
import { documentScope, grantScope } from './scopes.js';
import { artifactSink, presentGenerated, presentLog, storeGenerated } from './generated-files.js';

const encoder = new TextEncoder();
const mimeType = 'application/json';

function filenameFor(saveAs, fallback) {
  if (!saveAs) return fallback;
  // Browser downloads accept relative paths. Generated exports expose only one portable filename.
  const name = saveAs.replace(/[\\/:*?"<>|\p{C}]/gu, '-').replace(/^[. ]+|[. ]+$/gu, '');
  return name || fallback;
}

async function saveRecord(context, owner, { scope, signal, output, filename, result }) {
  const { tabId } = scope;
  const chunks = [encoder.encode(JSON.stringify(result))];
  if (output === 'artifact') return storeGenerated(context, owner, { filename, mimeType, chunks, tabId });
  return context.files.saveGenerated(
    { ...scope, signal, artifact: artifactSink(context, owner, { tabId, source: 'generated' }) },
    { chunks, bytes: chunks[0].byteLength },
    { filename, mimeType },
  );
}

async function listNetwork(context, owner, { devtools, scope, input }) {
  const { urlPattern, limit, clear, detail } = input;
  const { tabId, origin } = scope;
  const activity = await devtools.readLog(tabId, {
    kind: 'network',
    capture: true,
    origin,
    urlPattern,
    limit,
    clear,
    detail,
  });
  scope.grantSignal.throwIfAborted();
  if (detail) await scope.check();
  return presentLog(context, owner, {
    result: { tabId, ...activity, untrustedPageContent: true },
    filename: 'network',
  });
}

async function getRequest(context, owner, { scope, signal, input, records }) {
  const [request] = records;
  if (!request) {
    throw new BrowserToolError('That request is no longer in the shared tab’s log.', toolFailures.requestNotFound);
  }
  const { output = 'inline', saveAs } = input;
  const { tabId } = scope;
  const result = { tabId, request, untrustedPageContent: true };
  const filename = filenameFor(saveAs, 'request.json');
  if (output === 'inline')
    return presentGenerated(context, owner, {
      result,
      filename: 'request',
      maxBytes: maxLogReplyBytes,
      summary: { tabId },
    });
  return { tabId, file: await saveRecord(context, owner, { scope, signal, output, filename, result }) };
}

async function exportHar(context, owner, { scope, signal, input, records }) {
  const { output = 'artifact', saveAs } = input;
  const result = serializeHar(records);
  const filename = filenameFor(saveAs, 'requests.har');
  const file = await saveRecord(context, owner, { scope, signal, output, filename, result });
  return {
    tabId: scope.tabId,
    entries: records.length,
    pages: result.log.pages.length,
    redacted: true,
    omissions: {
      unavailableBodies: records.filter(({ omissions }) => omissions.requestBody || omissions.responseBody).length,
      pendingRequests: records.filter(({ complete }) => !complete).length,
    },
    file,
    untrustedPageContent: true,
  };
}

export async function readNetwork(context, owner, { input, signal }) {
  const { tabId, action = 'list' } = input;
  if (routeActions.has(action)) return manageRoutes(context, owner, { input, signal });
  const { devtools, scope } = await activityScope(context, owner, { tabId, signal });
  if (action === 'list') return listNetwork(context, owner, { devtools, scope, input });
  const records = await devtools.networkRecords(tabId, input);
  signal?.throwIfAborted();
  await scope.check();
  const request = { scope, signal, input, records };
  return action === 'get' ? getRequest(context, owner, request) : exportHar(context, owner, request);
}

const routeActions = new Set(['route', 'routes', 'unroute', 'clearRoutes']);

function responseBytes(context, owner, { body, base64Body, fileId }) {
  if (fileId) {
    const entry = context.artifacts.get(owner, fileId);
    if (!entry)
      throw new BrowserToolError('That fixture file is not available in this session.', toolFailures.artifactNotFound);
    return artifactBytes(requireUsableArtifact(entry, fileId));
  }
  if (base64Body !== undefined) return artifactBytes({ data: base64Body });
  return encoder.encode(body ?? '');
}

function prepareRoute(context, owner, route) {
  if (!route.response) return route;
  // An unspecified fixture response represents a successful HTTP request.
  const { headers = [], status = 200, statusText } = route.response;
  const bytes = responseBytes(context, owner, route.response);
  if (route.action === 'fulfill' && bytes.length && !canReplaceBody(route.method?.toUpperCase(), status))
    throw new Error('The selected HTTP method or status cannot carry a response body.');
  return { ...route, response: { headers, status, statusText, bytes } };
}

function routeResult(rules, { action, routeId }, route) {
  if (!rules && action === 'routes') return { routes: [] };
  if (!rules && action === 'unroute') return { routeId, removed: false };
  if (!rules) return { removed: 0 };
  if (action === 'route') return rules.add(route);
  if (action === 'routes') return { routes: rules.list() };
  if (action === 'unroute') return { routeId, removed: rules.remove(routeId) };
  return { removed: rules.clear() };
}

function routesEnded(action, rules) {
  return action === 'clearRoutes' || (action === 'unroute' && !rules?.list().length);
}

async function manageRoutes(context, owner, { input, signal }) {
  const { tabId, action } = input;
  const scope = await grantScope(context, owner, tabId);
  const devtools = context.devtools;
  if (!devtools?.networkRoutes)
    throw new BrowserToolError('Request routing is unavailable in this browser.', toolFailures.unsupportedCapability);
  const prepare = action === 'route' && prepareRoute(context, owner, input.route);
  const owned = await scope.features.get('network-routes');
  let rules = owned === devtools.networkRoutes(tabId) ? owned : undefined;
  if (prepare && !rules) rules = await startNetworkRouting(context, owner, { scope, signal, devtools });
  await scope.check();
  const result = routeResult(rules, input, prepare);
  if (routesEnded(action, rules)) await scope.features.disposer('network-routes')?.();
  return { tabId, ...result };
}

async function startNetworkRouting(context, owner, { scope, signal, devtools }) {
  const document = await documentScope(context, owner, scope.tabId);
  await startActivityLog(context, { scope: document, devtools, signal });
  return scope.features.start('network-routes', {
    signal,
    reuse: () => Boolean(devtools.networkRoutes(scope.tabId)),
    create: async (active) => {
      const report = (kinds) => reportRouteInterruption(scope, kinds);
      const dispose = await devtools.openNetworkRoutes({ ...scope, signal: active, newId: context.newId, report });
      return { value: devtools.networkRoutes(scope.tabId), dispose };
    },
  });
}
