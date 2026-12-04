import { safeUrl, webUrl } from '../urls.js';
import { ask } from './approvals.js';
import { assertNoObservedDialog, documentScope, frameScope, mapPoint } from './scopes.js';
import { getShared, record, release, tabChanged } from './sessions.js';
import { approveSite, navigateToSite, shareLoadedTab, siteApproved } from './sites.js';

export const actionNames = Object.freeze({
  browser_click: 'click',
  browser_type: 'type',
  browser_select: 'select',
  browser_upload: 'upload',
  browser_press: 'press',
  browser_check: 'check',
});

export async function act(context, owner, { name, input: args, signal }) {
  const { browser, dialogs } = context;
  const { tabId, ref } = args;
  const { state, url } = await getShared(context, owner, tabId);
  const resolved = resolveAction(state, ref, { name, args });
  const { entry, action, files } = resolved;
  const frame = entry.embedded ? await frameScope(context, owner, { tabId, target: entry }) : undefined;
  const request = actionRequest(resolved, ref, args);
  const target = await browser.runInPage(tabId, entry.documentId, { ...request, kind: 'inspect' });
  const description = describeAction(resolved, target, args);
  if (!(await ask(context, { owner, tabId, origin: entry.origin, description, signal })))
    throw new Error('Action declined, cancelled, or timed out.');
  const current = await getShared(context, owner, tabId);
  checkApprovedAction(current, state, { ...resolved, args, signal });
  let requireLocalPoint;
  if (frame) {
    await frame.check();
    assertNoObservedDialog(dialogs, tabId);
    requireLocalPoint = await browser.runInPage(tabId, entry.documentId, embeddedActionRequest(request, target));
    await mapPoint(context, frame, requireLocalPoint);
    signal?.throwIfAborted();
  }
  assertNoObservedDialog(dialogs, tabId);
  const opening = dialogs?.opening(tabId);
  try {
    const dispatch = browser.runInPage(tabId, entry.documentId, {
      ...request,
      kind: 'act',
      signature: target.signature,
      text: args.text,
      files,
      requireLocalPoint,
    });
    const result = opening ? await raceDialog(dispatch, opening) : await dispatch;
    recordAction(context, { tabId, action, entry, target, url, args, result });
    return { tabId, action, ...result };
  } catch (error) {
    if (error.name === 'PageOperationError') throw error;
    return {
      tabId,
      action,
      dispatched: 'unknown',
      observed: 'The document stopped responding. Inspect the page before retrying.',
    };
  } finally {
    opening?.close();
  }
}

function resolveAction(state, ref, { name, args }) {
  const refs = state.refs;
  const entry = refs.get(ref);
  if (!entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
  const action = actionNames[name];
  const files = action === 'upload' ? args.fileIds.map((id) => state.files.get(id)) : undefined;
  if (files?.some((file) => !file)) throw new Error('Select files again in the side panel.');
  return { refs, entry, action, files };
}

function actionRequest({ entry, action, files }, ref, args) {
  const request = { origin: entry.origin, action, ref, label: args.label, key: args.key, checked: args.checked };
  if (files) request.files = files.map(({ name, mimeType }) => ({ name, mimeType }));
  return request;
}

function checkApprovedAction(current, state, { refs, files, args, signal }) {
  if (current.state !== state || state.refs !== refs || signal?.aborted)
    throw new Error('The page or session changed before the action.');
  if (files && args.fileIds.some((id, index) => state.files.get(id) !== files[index])) {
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

function describeAction({ action, files }, target, args) {
  const element = `${target.role} “${target.label}”`;
  return {
    type: () => `Replace text in ${element} with “${args.text.slice(0, 180)}${args.text.length > 180 ? '…' : ''}”`,
    select: () => `Select “${args.label}” in ${element}`,
    upload: () => `Attach ${files.map(({ name }) => name).join(', ')} to ${element}`,
    click: () => `Click ${element}`,
    press: () => `Press ${args.key} on ${element}`,
    check: () => `${args.checked ? 'Check' : 'Uncheck'} ${element}`,
  }[action]();
}

function raceDialog(dispatch, opening) {
  return Promise.race([
    dispatch,
    opening.result.then(() => ({
      dispatched: 'queued',
      requiresDialog: true,
      observed: 'Chrome opened a JavaScript dialog. Handle it before continuing.',
    })),
  ]);
}

function recordAction(context, { tabId, action, entry, target, url, args, result }) {
  const { onOperation } = context;
  record(context, `${action[0].toUpperCase() + action.slice(1)} dispatched on ${entry.origin}.`);
  if (
    !entry.embedded &&
    result.dispatched === true &&
    !['press', 'check'].includes(action) &&
    !url.search &&
    !url.hash
  ) {
    onOperation({
      tabId,
      origin: url.origin,
      action,
      path: url.pathname,
      role: target.role,
      label: target.label,
      option: args.label,
    });
  }
}

export async function navigate(context, owner, { input: { tabId, url: destination }, signal }) {
  const { browser, onOperation } = context;
  const { state, url } = await getShared(context, owner, tabId);
  const next = webUrl(destination);
  if (!next) throw new Error('Navigation needs an HTTP(S) web page.');
  await approveDestination(context, owner, {
    tabId,
    from: url,
    to: next,
    signal,
    review: { description: `Open ${safeUrl(next.href)}`, declined: 'Navigation declined, cancelled, or timed out.' },
  });
  const current = await getShared(context, owner, tabId);
  if (current.state !== state || current.url.href !== url.href || signal?.aborted) {
    throw new Error('The page or session changed before navigation.');
  }
  if (next.origin !== url.origin) return navigateToSite(context, owner, { tabId, from: url, to: next, signal });
  tabChanged(context, tabId, { status: 'loading' });
  await browser.navigate(tabId, next.href);
  record(context, `Navigation requested on ${url.origin}.`);
  if (!next.search && !next.hash) onOperation({ tabId, origin: url.origin, action: 'navigate', path: next.pathname });
  return { tabId, dispatched: true, observed: 'The browser accepted the navigation. Take a snapshot after it loads.' };
}

// Another or already approved site uses the site approval. Same-site pages and other tab actions keep their review.
async function approveDestination(context, owner, { tabId, from, to, signal, review }) {
  if (to && (to.origin !== from.origin || siteApproved(context, owner, to.origin))) {
    await approveSite(context, owner, { url: to, tabId, signal });
    return;
  }
  if (!(await ask(context, { owner, tabId, origin: from.origin, description: review.description, signal }))) {
    throw new Error(review.declined);
  }
}

export async function scroll(context, owner, { input: { tabId, direction, pixels = 700, ref }, signal }) {
  const { browser, tabs } = context;
  const scope = await documentScope(context, owner, tabId);
  const reference = scrollReference(tabs, tabId, ref);
  const frame = reference?.embedded
    ? await frameScope(context, owner, { tabId, target: reference, preparedScope: scope })
    : scope;
  const { origin, documentId, check } = frame;
  const target = reference?.documentId ?? documentId;
  const input = { origin, ref, direction, pixels };
  const { label } = await browser.runInPage(tabId, target, { ...input, kind: 'scroll-inspect' });
  if (
    !(await ask(context, {
      owner,
      tabId,
      origin,
      description: `Scroll ${label} ${direction} by ${pixels} pixels`,
      signal,
    }))
  ) {
    throw new Error('Scrolling declined, cancelled, or timed out.');
  }
  await check();
  signal?.throwIfAborted();
  const result = await browser.runInPage(tabId, target, { ...input, kind: 'scroll', label });
  record(context, `Scroll dispatched on ${origin}.`);
  return { tabId, ...result };
}

function scrollReference(tabs, tabId, ref) {
  if (ref === undefined) return undefined;
  const reference = tabs.get(tabId)?.refs.get(ref);
  if (!reference) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
  return reference;
}

export async function history(context, owner, { input: { tabId, direction }, signal }) {
  const { browser } = context;
  const { origin, documentId, check } = await documentScope(context, owner, tabId);
  const request = { origin, direction };
  const entry = await browser.runInPage(tabId, documentId, { ...request, kind: 'history-inspect' });
  const description =
    direction === 'reload' ? `Reload ${safeUrl(entry.url)}` : `Go ${direction} to ${safeUrl(entry.url)}`;
  if (!(await ask(context, { owner, tabId, origin, description, signal })))
    throw new Error('Navigation declined, cancelled, or timed out.');
  await check();
  signal?.throwIfAborted();
  const result = await browser.runInPage(tabId, documentId, { ...request, kind: 'history', entry });
  tabChanged(context, tabId, { status: 'loading' });
  record(context, `History navigation requested on ${origin}.`);
  return { tabId, ...result };
}

export async function changeTab(context, owner, { input: { tabId, action, url: destination }, signal }) {
  const { browser, tabs, clients } = context;
  const { state, url, tab } = await getShared(context, owner, tabId);
  const refs = state.refs;
  const { next, description } = prepareTabChange(action, url, destination);
  const review = { description, declined: 'Tab action declined or cancelled.' };
  await approveDestination(context, owner, { tabId, from: url, to: next, signal, review });
  const current = await getShared(context, owner, tabId);
  checkTabChange(current, { state, url }, signal);
  if (action === 'close') {
    await browser.closeTab(tabId);
    release(context, tabId);
    return { tabId, disposed: true };
  }
  if (action === 'focus') {
    await browser.focusTab(tabId);
    return { tabId, focused: true };
  }
  const canShare = () => !signal?.aborted && !context.paused && tabs.get(tabId) === state && state.refs === refs;
  if (!canShare()) throw new Error('The parent tab changed before the action.');
  const opened = await browser.openTab(next.href, tab);
  const child = await shareLoadedTab(context, owner, {
    tabId: opened.id,
    origin: next.origin,
    canShare,
    requireComplete: true,
  });
  if (!child) return unsharedTabReceipt(opened.id);
  const grouped = await browser.groupTab(child, owner, clients.get(owner));
  return { tabId: child.id, opened: true, shared: true, grouped };
}

function prepareTabChange(action, url, destination) {
  const next = destination && webUrl(destination);
  if (action === 'open' && !next) throw new Error('New tabs must open an HTTP(S) web page.');
  const description =
    action === 'open'
      ? `Open ${safeUrl(next.href)} in an AINSEP tab`
      : `${action === 'focus' ? 'Focus' : 'Close'} the shared tab at ${safeUrl(url.href)}`;
  return { next, description };
}

function checkTabChange(current, { state, url }, signal) {
  if (current.state !== state || current.url.href !== url.href) throw new Error('The shared tab changed.');
  signal?.throwIfAborted();
}

function unsharedTabReceipt(tabId) {
  return {
    tabId,
    opened: true,
    shared: false,
    observed: 'Chrome opened the tab. Share it directly if access is still needed.',
  };
}
