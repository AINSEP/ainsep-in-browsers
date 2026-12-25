import { ask } from './approvals.js';
import { presentEvaluation } from './evaluation-results.js';
import { documentLifetime } from './native-tools.js';
import { documentScope, referenceScope } from './scopes.js';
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
  const { tabId, ref, expression } = input;
  const target = ref ? await referenceScope(context, owner, input) : undefined;
  const main = target?.main ?? (await documentScope(context, owner, tabId));
  const scope = target?.scope ?? main;
  const origin = target?.entry.site ?? main.origin;
  const description = `Run JavaScript on ${origin}: ${scriptPreview(expression)}`;
  await approve(context, { owner, scope, description, signal }, 'JavaScript run declined or cancelled.');
  const result = target
    ? await evaluateReference(context, target, { ref, expression, signal: documentLifetime(main, signal) })
    : await devtools.evaluate({ ...main, signal, expression, complete: true });
  record(context, `Ran JavaScript on ${origin}.`);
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
  await scope.features.start('activity-log', {
    signal,
    reuse: () => devtools.tracking(scope.tabId),
    create: (active) => openLog(devtools, scope, active),
  });
  state.logReadingApproved = true;
  record(context, `Started console and network tracking on ${scope.origin}.`);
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

async function readActivity(context, owner, { input, signal, kind }) {
  const devtools = devtoolsPort(context);
  const { tabId, pattern, urlPattern, onlyErrors, limit, clear } = input;
  const scope = await documentScope(context, owner, tabId);
  await startReading(context, { owner, scope, devtools, signal });
  const query = { origin: scope.origin, kind, pattern, urlPattern, onlyErrors, limit, clear };
  if (input.detail) Object.assign(query, { detail: true });
  scope.grantSignal.throwIfAborted();
  const activity = await devtools.readLog(tabId, query);
  scope.grantSignal.throwIfAborted();
  if (input.detail) await scope.check();
  return { tabId, ...activity, untrustedPageContent: true };
}

export function readConsole(context, owner, request) {
  return readActivity(context, owner, { ...request, kind: 'console' });
}

export function readNetwork(context, owner, request) {
  return readActivity(context, owner, { ...request, kind: 'network' });
}
