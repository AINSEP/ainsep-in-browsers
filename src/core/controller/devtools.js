import { manageLogpoints } from './logpoint-tools.js';
import { ask } from './approvals.js';
import { presentEvaluation } from './evaluation-results.js';
import { presentLog } from './generated-files.js';
import { documentLifetime } from './native-tools.js';
import { documentScope, grantScope, referenceScope } from './scopes.js';
import { record } from './sessions.js';

// Long enough to recognize the script on the approval card without filling the sidebar.
const previewLength = 300;

function devtoolsPort({ devtools }) {
  if (!devtools) throw new Error('Developer tools are unavailable in this browser.');
  return devtools;
}

function scriptPreview(expression) {
  // Show the script on one line so line breaks cannot hide part of it on the approval card.
  const line = expression.replace(/\s+/gu, ' ').trim();
  if (line.length <= previewLength) return line;
  // Say how much is hidden so the user can decline a script they cannot read in full.
  return `${line.slice(0, previewLength)}… (${line.length - previewLength} more characters not shown)`;
}

async function approve(context, { owner, scope, description, signal }, declined) {
  const { tabId, origin } = scope;
  if (!(await ask(context, { owner, tabId, origin, description, signal }))) throw new Error(declined);
  await scope.check();
  signal?.throwIfAborted();
}

export async function evaluate(context, owner, { input, signal }) {
  const devtools = devtoolsPort(context);
  const { tabId, ref, expression, timeoutMs } = input;
  const target = ref ? await referenceScope(context, owner, input) : undefined;
  const main = target?.main ?? (await documentScope(context, owner, tabId));
  const scope = target?.scope ?? main;
  const origin = target?.entry.site ?? main.origin;
  const description = `Run JavaScript on ${origin}: ${scriptPreview(expression)}`;
  await approve(context, { owner, scope, description, signal }, 'JavaScript run declined or cancelled.');
  const result = target
    ? await evaluateReference(context, target, { ref, expression, signal: documentLifetime(main, signal) })
    : await devtools.evaluate({ ...main, signal, expression, timeoutMs, complete: true });
  record(context, 'activityJavascript', { origin });
  return presentEvaluation(context, owner, { input, result, scope: { ...main, signal } });
}

async function evaluateReference(context, { entry, scope }, { ref, expression, signal }) {
  const { browser, devtools, newId } = context;
  if (!devtools.evaluateElement) throw new Error('This browser cannot evaluate scripts on a referenced element.');
  const { tabId, origin } = scope;
  const { documentId } = entry;
  const eventName = `ainsep-element-${newId()}`;
  const deliver = async () => {
    signal.throwIfAborted();
    return browser.runInPage(tabId, documentId, { kind: 'deliver-ref', ref, origin, eventName });
  };
  return devtools.evaluateElement({
    tabId,
    documentId,
    origin,
    expression,
    eventName,
    deliver,
    signal,
    check: scope.check,
  });
}

async function startReading(context, { owner, scope, devtools, signal }) {
  scope.grantSignal.throwIfAborted();
  const state = context.tabs.get(scope.tabId);
  if (state.logReadingApproved && devtools.tracking(scope.tabId)) return;
  const description = `Let this session read console messages and network requests on ${scope.origin}?`;
  await approve(context, { owner, scope, description, signal }, 'Console and network access declined or cancelled.');
  await startActivityLog(context, { scope, devtools, signal });
  state.logReadingApproved = true;
  record(context, 'activityDiagnostics', { origin: scope.origin });
}

export function startActivityLog(context, { scope, devtools, signal }) {
  return scope.features.start('activity-log', {
    signal,
    reuse: () => devtools.tracking(scope.tabId),
    create: (active) => openLog(devtools, { ...scope, newId: context.newId }, active),
  });
}

async function openLog(devtools, scope, signal) {
  await scope.check();
  const dispose = () => devtools.stopLog(scope.tabId);
  try {
    await devtools.startLog({ ...scope, signal });
  } catch (error) {
    // A caller can cancel at the same time the adapter publishes its log and finishes startup.
    if (signal.aborted) await dispose().catch(() => {});
    throw error;
  }
  return { value: undefined, dispose };
}

export async function activityScope(context, owner, { tabId, signal }) {
  const devtools = devtoolsPort(context);
  const scope = await documentScope(context, owner, tabId);
  await startReading(context, { owner, scope, devtools, signal });
  scope.grantSignal.throwIfAborted();
  return { devtools, scope };
}

async function readConsoleEntries(context, owner, { input, signal }) {
  const { tabId, pattern, onlyErrors, limit, clear, after, source } = input;
  const { devtools, scope } = await activityScope(context, owner, { tabId, signal });
  const query = { origin: scope.origin, kind: 'console', pattern, urlPattern: undefined, onlyErrors, limit, clear };
  const workers = await workerCoverage(devtools, { tabId, source });
  if (input.action || after !== undefined || source) Object.assign(query, { cursor: true, after, source });
  const activity = await devtools.readLog(tabId, query);
  scope.grantSignal.throwIfAborted();
  const result = { tabId, ...activity, ...workers, untrustedPageContent: true };
  return presentLog(context, owner, { result, filename: 'console' });
}

function workerCoverage(devtools, { tabId, source }) {
  if (source === 'service_worker' || source === 'all') return devtools.startWorkerLog(tabId);
  return undefined;
}

async function subscribeConsole(context, owner, { input, signal, emitDeveloper }) {
  const { tabId, pattern, onlyErrors, after, source } = input;
  const { devtools, scope } = await activityScope(context, owner, { tabId, signal });
  const workers = await workerCoverage(devtools, { tabId, source });
  const feed = devtools.consoleFeed(tabId);
  const id = context.newId();
  const subscription = await scope.features.start(`console:${id}`, {
    signal,
    create: async (active) => {
      const emit = (event) => {
        if (!active.aborted) emitDeveloper?.({ tabId, ...event });
      };
      const value = feed.subscribe({ id, after, pattern, onlyErrors, source, emit });
      return { value, dispose: () => feed.unsubscribe(id) };
    },
  });
  return { tabId, ...subscription, ...workers };
}

async function unsubscribeConsole(context, owner, { tabId, subscriptionId }) {
  const scope = await grantScope(context, owner, tabId);
  const dispose = scope.features.disposer(`console:${subscriptionId}`);
  await dispose?.();
  return { tabId, subscriptionId, removed: Boolean(dispose) };
}

const logpointActions = new Set(['setLogpoint', 'logpoints', 'removeLogpoint', 'clearLogpoints']);

export function readConsole(context, owner, request) {
  const { action } = request.input;
  if (logpointActions.has(action)) return manageLogpoints(context, owner, { ...request, startActivityLog });
  if (action === 'subscribe') return subscribeConsole(context, owner, request);
  if (action === 'unsubscribe') return unsubscribeConsole(context, owner, request.input);
  return readConsoleEntries(context, owner, request);
}
