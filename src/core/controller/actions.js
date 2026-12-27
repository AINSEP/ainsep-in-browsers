import { BrowserToolError, staleRefError, toolFailures } from '../../protocol/errors.js';
import { safeUrl, webUrl } from '../urls.js';
import { clickOutcome, watchActivation } from './click-downloads.js';
import { ask } from './approvals.js';
import { leavePage } from './leaving.js';
import { forgetLoadFailure } from './load-failures.js';
import { assertNoObservedDialog, documentScope, frameScope, mapPoint } from './scopes.js';
import { pickFromControl } from './pick.js';
import {
  getShared,
  getSharedForNavigation,
  record,
  releaseIfCurrent,
  TabReleasedError,
  tabChanged,
} from './sessions.js';
import { shareLoadedTab, unsharedTabReceipt } from './sites.js';
import { chooserUpload, uploadFiles } from './upload-sources.js';

export const actionNames = Object.freeze({
  browser_click: 'click',
  browser_type: 'type',
  browser_select: 'select',
  browser_upload: 'upload',
  browser_press: 'press',
  browser_check: 'check',
});

// One whole sentence per action. An action word placed inside a translated sentence would stay English.
export const actionActivityKeys = Object.freeze({
  click: 'activityClick',
  type: 'activityType',
  select: 'activitySelect',
  upload: 'activityUpload',
  press: 'activityPress',
  check: 'activityCheck',
});

export async function act(context, owner, toolCall) {
  const { input: args, signal } = toolCall;
  const { browser, dialogs, nativeInput } = context;
  const { tabId, ref } = args;
  const { state, url } = await getShared(context, owner, tabId);
  const resolved = await resolveAction(context, owner, { state, toolCall });
  const { entry, action, files, preview } = resolved;
  const frame = entry.embedded ? await frameScope(context, owner, { tabId, target: entry }) : undefined;
  const request = actionRequest(resolved, ref, args);
  const target = await browser.runInPage(tabId, entry.documentId, { ...request, kind: 'inspect' });
  if (args.chooser && !nativeInput?.upload)
    throw new Error('This browser cannot attach files through a page control. Upload to the file input directly.');
  const description = describeAction(resolved, target, args);
  if (!(await ask(context, { owner, tabId, origin: entry.site, description, preview, signal })))
    throw new Error('Action declined, cancelled, or timed out.');
  const current = await getShared(context, owner, tabId);
  checkApprovedAction(current, state, { ...resolved, signal });
  if (args.chooser) return chooserUpload(context, owner, { tabId, ref, entry, target, files, signal });
  let requireLocalPoint;
  if (frame) {
    await frame.check();
    assertNoObservedDialog(dialogs, tabId);
    requireLocalPoint = await browser.runInPage(tabId, entry.documentId, embeddedActionRequest(request, target));
    await mapPoint(context, frame, requireLocalPoint);
    signal?.throwIfAborted();
  }
  assertNoObservedDialog(dialogs, tabId);
  const pick = (signal) => pickFromControl(context, owner, { tabId, entry, args, signal });
  const result = await dispatchAction(
    context,
    {
      tabId,
      entry,
      action,
      target,
      signal,
      request: { ...request, kind: 'act', signature: target.signature, text: args.text, files, requireLocalPoint },
    },
    pick,
  );
  if (result.dispatched !== 'unknown') recordAction(context, { tabId, action, entry, target, url, args, result });
  return { tabId, action, ...result };
}

async function dispatchAction(context, scope, pick) {
  const opening = context.dialogs?.opening(scope.tabId);
  try {
    const outcome = await dispatchPress(context, scope, opening);
    return outcome.picker ? await racePicker(pick, opening, scope.signal) : outcome;
  } finally {
    opening?.close();
  }
}

async function dispatchPress(context, { tabId, entry, action, target, signal, request }, opening) {
  const { browser } = context;
  const { role, destination } = target;
  const control = { tabId, action, key: request.key, origin: entry.site, role, destination };
  const activation = watchActivation(context, control, signal);
  try {
    const dispatch = browser.runInPage(tabId, entry.documentId, request);
    const result = await raceDialog(dispatch, opening);
    return await clickOutcome(result, activation);
  } catch (error) {
    if (error.name === 'PageOperationError') throw error;
    return await clickOutcome(
      {
        dispatched: 'unknown',
        observed: 'The document stopped responding. Inspect the page before retrying.',
      },
      activation,
    );
  } finally {
    activation.stop();
  }
}

/**
 * @typedef {{name: string, mimeType: string, data: string}} ActionFile
 * @typedef {{refs: Map<string, ActionReference>, entry: ActionReference, action: string, files?: ActionFile[], preview?: string, verifyFiles?: () => boolean}} ResolvedAction
 * @typedef {{origin: string, site: string, documentId: string, embedded?: boolean}} ActionReference
 */

/** @returns {Promise<ResolvedAction>} */
async function resolveAction(context, owner, { state, toolCall }) {
  const refs = state.refs;
  const entry = refs.get(toolCall.input.ref);
  if (!entry) throw staleRefError();
  const action = actionNames[toolCall.name];
  if (action !== 'upload') return { refs, entry, action };
  return { refs, entry, action, ...(await uploadFiles(context, owner, { state, toolCall })) };
}

/** @param {Pick<ResolvedAction, 'entry' | 'action' | 'files'>} resolved */
function actionRequest({ entry, action, files }, ref, args) {
  const request = {
    origin: entry.origin,
    action,
    ref,
    label: args.label,
    key: args.key,
    checked: args.checked,
    ...(args.labels && { labels: args.labels }),
    ...(args.date && { date: args.date }),
    ...(args.chooser && { chooser: true }),
    ...(args.drop && { drop: true }),
    ...(args.consentSave && { consentSave: args.consentSave }),
    ...(args.append && { append: true }),
    ...(args.enterToken && { enterToken: args.enterToken }),
    ...(args.format && { format: args.format }),
    ...(files && { files: files.map(({ name, mimeType }) => ({ name, mimeType })) }),
  };
  return request;
}

function checkApprovedAction(
  current,
  state,
  /** @type {Pick<ResolvedAction, 'refs' | 'verifyFiles'> & {signal?: AbortSignal}} */ { refs, verifyFiles, signal },
) {
  signal?.throwIfAborted();
  if (current.state !== state || state.refs !== refs)
    throw new BrowserToolError('The page or session changed before the action.', toolFailures.navigation);
  if (verifyFiles && !verifyFiles()) {
    throw new Error('The attachments changed while approval was pending.');
  }
}

function embeddedActionRequest(request, target) {
  return {
    ...request,
    kind: 'pointer-point',
    signature: target.signature,
    frameLocal: true,
    forAct: true,
    reveal: true,
  };
}

/** @param {Pick<ResolvedAction, 'action' | 'files'>} resolved */
function describeAction({ action, files }, target, args) {
  const element = `${target.role} “${target.label}”`;
  return {
    type: () => describeTyping(args, element),
    select: () => describeSelection(args, element),
    upload: () =>
      `${args.drop ? 'Drop' : 'Attach'} ${files.map(({ name }) => name).join(', ')} ${args.drop ? 'on' : 'to'} ${element}`,
    click: () => `Click ${element}`,
    press: () => `Press ${args.key} on ${element}`,
    check: () => `${args.checked ? 'Check' : 'Uncheck'} ${element}`,
  }[action]();
}

// Long text would push the rest of the request out of view.
const typedPreviewChars = 180;

function describeTyping({ text, append }, element) {
  const preview = `“${text.slice(0, typedPreviewChars)}${text.length > typedPreviewChars ? '…' : ''}”`;
  return append ? `Add ${preview} to the end of ${element}` : `Replace text in ${element} with ${preview}`;
}

function describeSelection({ date, label = date, labels = [label] }, element) {
  if (!labels.length) return `Clear the selection in ${element}`;
  return `Select ${labels.map((name) => `“${name}”`).join(', ')} in ${element}`;
}

function raceDialog(dispatch, opening) {
  if (!opening) return dispatch;
  return Promise.race([
    dispatch,
    opening.result.then(() => ({
      dispatched: 'queued',
      requiresDialog: true,
      observed: 'Chrome opened a JavaScript dialog. Handle it before continuing.',
    })),
  ]);
}

async function racePicker(pick, opening, signal) {
  signal?.throwIfAborted();
  const stop = new AbortController();
  const gate = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const cancelled = Promise.withResolvers();
  const cancel = () => cancelled.reject(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    // Keep the dialog watch through cleanup, which can itself run page handlers.
    return await Promise.race([raceDialog(pick(gate), opening), cancelled.promise]);
  } finally {
    // A page step can finish after the receipt. The picker must issue no further selection steps.
    stop.abort();
    signal?.removeEventListener('abort', cancel);
  }
}

// Saved workflows replay an upload against a file input and a selection by one label, so they cannot repeat a drop, a set or a date.
// They replay typing as a plain replacement.
function replayable(action, { drop, labels, date, append, format }) {
  if (drop || labels || date || append || format === 'html') return false;
  return !['press', 'check'].includes(action);
}

function recordAction(context, { tabId, action, entry, target, url, args, result }) {
  const { onOperation } = context;
  record(context, actionActivityKeys[action], { origin: entry.site });
  if (result.dispatched !== true) return;
  if (entry.embedded || !replayable(action, args) || url.search || url.hash) {
    context.onUnsupportedWorkflowStep?.({
      tabId,
      origin: url.origin,
      unsupported: 'An action targeted a frame or used inputs that cannot be replayed.',
    });
    return;
  }
  onOperation({
    tabId,
    origin: url.origin,
    action,
    path: `${url.pathname}${url.search}${url.hash}`,
    role: target.role,
    label: target.label,
    option: args.label,
  });
}

export async function navigate(context, owner, { input: { tabId, url: destination }, signal }) {
  const { browser, onOperation } = context;
  const { state, url } = await getSharedForNavigation(context, owner, tabId);
  const next = webUrl(destination);
  if (!next) throw new Error('Navigation needs a page the browser allows.');
  const description = `Open ${safeUrl(next.href)}`;
  if (!(await ask(context, { owner, tabId, origin: state.origin, description, signal })))
    throw new Error('Navigation declined, cancelled, or timed out.');
  const leave = async () => {
    const current = await getSharedForNavigation(context, owner, tabId);
    signal?.throwIfAborted();
    if (current.state !== state || current.url.href !== url.href) {
      throw new BrowserToolError('The page or session changed before navigation.', toolFailures.navigation);
    }
    tabChanged(context, tabId, { status: 'loading' });
    forgetLoadFailure(context, tabId);
    await browser.navigate(tabId, next.href);
  };
  const prompt = await leavePage(context, owner, { tabId, leave, signal });
  if (prompt) return { tabId, ...prompt };
  record(context, 'activityNavigation', { origin: next.origin });
  if (next.origin === url.origin)
    onOperation({ tabId, origin: url.origin, action: 'navigate', path: `${next.pathname}${next.search}${next.hash}` });
  return { tabId, dispatched: true, observed: 'The browser accepted the navigation. Take a snapshot after it loads.' };
}

export async function scroll(context, owner, { input: { tabId, direction, pixels = 700, ref }, signal }) {
  const { browser, tabs } = context;
  const scope = await documentScope(context, owner, tabId);
  const reference = scrollReference(tabs, tabId, ref);
  const frame = reference?.embedded
    ? await frameScope(context, owner, { tabId, target: reference, preparedScope: scope })
    : scope;
  const { origin, documentId, check } = frame;
  const site = reference?.site ?? scope.origin;
  const target = reference?.documentId ?? documentId;
  const input = { origin, ref, direction, pixels };
  const { label } = await browser.runInPage(tabId, target, { ...input, kind: 'scroll-inspect' });
  if (
    !(await ask(context, {
      owner,
      tabId,
      origin: site,
      description: direction ? `Scroll ${label} ${direction} by ${pixels} pixels` : `Scroll to an element ${label}`,
      signal,
    }))
  ) {
    throw new Error('Scrolling declined, cancelled, or timed out.');
  }
  await check();
  signal?.throwIfAborted();
  const result = await browser.runInPage(tabId, target, { ...input, kind: 'scroll', label });
  record(context, 'activityScroll', { origin: site });
  return { tabId, ...result };
}

function scrollReference(tabs, tabId, ref) {
  if (ref === undefined) return undefined;
  const reference = tabs.get(tabId)?.refs.get(ref);
  if (!reference) throw staleRefError();
  return reference;
}

const historyMethods = { back: 'goBack', forward: 'goForward', reload: 'reload' };

export async function history(context, owner, { input: { tabId, direction }, signal }) {
  const { browser } = context;
  const { origin, href, check } = await documentScope(context, owner, tabId);
  const description = direction === 'reload' ? `Reload ${safeUrl(href)}` : `Go ${direction} from ${safeUrl(href)}`;
  if (!(await ask(context, { owner, tabId, origin, description, signal })))
    throw new Error('Navigation declined, cancelled, or timed out.');
  const leave = async () => {
    await check();
    signal?.throwIfAborted();
    tabChanged(context, tabId, { status: 'loading' });
    forgetLoadFailure(context, tabId);
    await browser[historyMethods[direction]](tabId);
  };
  const prompt = await leavePage(context, owner, { tabId, leave, signal });
  if (prompt) return { tabId, ...prompt };
  record(context, 'activityHistoryNavigation', { origin });
  return { tabId, dispatched: true, observed: 'The browser accepted the navigation. Take a snapshot after it loads.' };
}

export async function changeTab(context, owner, { input: { tabId, action, url: destination }, signal }) {
  const { browser, tabs } = context;
  const { state, url, tab } = await getShared(context, owner, tabId);
  const refs = state.refs;
  const { next, description } = prepareTabChange(action, url, destination);
  if (!(await ask(context, { owner, tabId, origin: url.origin, description, signal })))
    throw new Error('Tab action declined or cancelled.');
  const current = await getShared(context, owner, tabId);
  checkTabChange(current, { state, url }, signal);
  if (action === 'close') {
    return closeSharedTab(context, owner, { tabId, state, url, signal });
  }
  if (action === 'focus') {
    await browser.focusTab(tabId);
    return { tabId, focused: true };
  }
  const canShare = () => !signal?.aborted && !context.paused && tabs.get(tabId) === state && state.refs === refs;
  if (!canShare()) throw new Error('The parent tab changed before the action.');
  const opened = await browser.openTab(next.href, tab);
  const shared = await shareLoadedTab(context, owner, { tabId: opened.id, canShare });
  if (!shared) return unsharedTabReceipt(opened.id);
  const { tab: child, grouped } = shared;
  return { tabId: child.id, opened: true, shared: true, grouped };
}

async function closeSharedTab(context, owner, { tabId, state, url, signal }) {
  const leave = async () => {
    const current = await getShared(context, owner, tabId);
    if (context.tabs.get(tabId) !== state) throw new TabReleasedError();
    checkTabChange(current, { state, url }, signal);
    await context.browser.closeTab(tabId);
  };
  const prompt = await leavePage(context, owner, { tabId, leave, signal });
  if (prompt) return { tabId, ...prompt };
  releaseIfCurrent(context, tabId, state);
  return { tabId, disposed: true };
}

function prepareTabChange(action, url, destination) {
  if (action !== 'open') {
    return { description: `${action === 'focus' ? 'Focus' : 'Close'} the shared tab at ${safeUrl(url.href)}` };
  }
  const next = webUrl(destination);
  if (!next) throw new Error('New tabs must open a page the browser allows.');
  return { next, description: `Open ${safeUrl(next.href)} in an AINSEP tab` };
}

function checkTabChange(current, { state, url }, signal) {
  if (current.state !== state || current.url.href !== url.href) throw new Error('The shared tab changed.');
  signal?.throwIfAborted();
}
