import { BrowserToolError, staleRefError, toolFailures } from '../../protocol/errors.js';
import { frameChain } from '../frame-chain.js';
import { safeUrl, webUrl } from '../urls.js';
import { allowedFrame, documentScope, frameScope, observationTargets } from './scopes.js';
import { getShared, requireSharedTab } from './sessions.js';

const snapshotBudget = 4_600;
const encoder = new TextEncoder();

export async function snapshot(context, owner, { input: { tabId, includeText = false } }) {
  const { tabs, browser, newId } = context;
  const { state, url } = await getShared(context, owner, tabId);
  const refs = new Map([...state.refs].filter(([, entry]) => entry.stable));
  const identity = { state, refs };
  state.refs = refs;
  const candidates = (await browser.frames(tabId)) ?? [];
  const { main, selected } = selectSnapshotFrames(candidates, state, url);
  const frames = [];
  let skipped = candidates.length - selected.length;
  const budget = { remaining: snapshotBudget };
  for (const [index, frame] of selected.entries()) {
    assertSnapshotCurrent(tabs, tabId, identity);
    try {
      const frameUrl = webUrl(frame.url);
      const embedded =
        frame !== main &&
        frameChain(candidates, frame.documentId).some((entry) => webUrl(entry.url)?.origin !== url.origin);
      if (embedded && !(await browser.hasAccess(frameUrl))) {
        skipped++;
        continue;
      }
      const read = await browser.runInPage(tabId, frame.documentId, {
        kind: 'snapshot',
        origin: frameUrl.origin,
        snapshotId: newId(),
        includeText,
        maxElements: frame === main ? 40 : 10,
      });
      const result = packSnapshotFrame(read, frame, { frameUrl, embedded, includeText, main, budget, refs });
      if (!result) {
        skipped += selected.length - index;
        break;
      }
      frames.push(result);
    } catch (error) {
      rethrowMainFrameFailure(frame, main, error);
      skipped++;
    }
  }
  assertSnapshotCurrent(tabs, tabId, identity);
  return { tabId, untrustedPageContent: true, frames, skippedFrames: skipped };
}

function rethrowMainFrameFailure(frame, main, error) {
  if (frame === main) throw error;
}

function assertSnapshotCurrent(tabs, tabId, { state, refs }) {
  if (tabs.get(tabId) !== state || state.refs !== refs)
    throw new BrowserToolError('The page changed during the snapshot.', toolFailures.navigation);
}

function selectSnapshotFrames(candidates, state, url) {
  const main = candidates.find(
    (frame) => frame.frameId === 0 && frame.documentLifecycle === 'active' && frame.documentId,
  );
  if (!main || new URL(main.url).href !== url.href)
    throw new BrowserToolError('The page is still changing. Try a new snapshot.', toolFailures.navigation);
  const eligible = candidates.filter(
    (frame) =>
      frame !== main &&
      frame.documentId &&
      frameChain(candidates, frame.documentId).at(-1)?.documentId === main.documentId &&
      allowedFrame(state, frame, main),
  );
  // A snapshot probes frames serially. Keep the walk short and report all skipped frames.
  return { main, selected: [main, ...eligible].slice(0, 6) };
}

function packSnapshotFrame(read, frame, { frameUrl, embedded, includeText, main, budget, refs }) {
  const result = {
    frameId: frame.frameId,
    url: safeUrl(frame.url),
    title: read.title,
    elements: [],
    omitted: read.omitted,
  };
  if (includeText) result.text = read.text.slice(0, frame === main ? 1100 : 160);
  budget.remaining -= encoder.encode(JSON.stringify(result)).length + 1;
  if (budget.remaining < 0) return undefined;
  for (const element of read.elements) {
    const size = encoder.encode(JSON.stringify(element)).length + 1;
    if (size > budget.remaining) {
      result.omitted = true;
      break;
    }
    budget.remaining -= size;
    refs.set(element.ref, {
      documentId: frame.documentId,
      frameId: frame.frameId,
      origin: frameUrl.origin,
      embedded,
      label: element.label,
    });
    result.elements.push(element);
  }
  return result;
}

// A short list keeps repeated controls useful without overcrowding the tool result.
const findResults = 10;
// One nearby token can break a tie, but a smaller margin leaves the result for the caller to choose.
const winningMargin = 2;

export async function find(context, owner, { input }) {
  const { tabId, query, ref, frameId } = input;
  const { browser, newId } = context;
  const main = await documentScope(context, owner, tabId);
  const registry = main.references();
  const { entry, target } = resolveReadTarget(registry, input);
  const operation = { kind: 'rank-find', query };
  const read =
    ref || frameId !== undefined
      ? await findInScope(context, owner, {
          main,
          target,
          entry,
          operation: { ...operation, ref, snapshotId: newId() },
        })
      : await findInFrames(browser, main, operation);
  await main.check();
  const matches = read.matches.sort((a, b) => b.score - a.score).slice(0, findResults);
  for (const { ref, frameId, label } of matches) {
    const frame = read.targets.find((candidate) => candidate.frameId === frameId);
    if (ref) registry.set(ref, { ...frame, label, stable: true });
  }
  const [first, second] = matches;
  const best = first?.ref && first.score - (second?.score ?? 0) >= winningMargin ? first : undefined;
  return { tabId, untrustedPageContent: true, matches, ...(best && { best }), omitted: read.omitted };
}

async function findInScope(context, owner, { main, target, entry, operation }) {
  const { tabId } = main;
  // Stable find references support host-permitted reads. Explicit frame IDs use the existing embedded grant.
  const scope = target ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main;
  const targets = await observationTargets(context.browser, main);
  const documentId = entry?.documentId ?? scope.documentId;
  const frame = targets.find((candidate) => candidate.documentId === documentId);
  if (!frame) throw new Error('The frame is no longer readable.');
  const result = await context.browser.runInPage(tabId, documentId, { ...operation, origin: scope.origin });
  await scope.check();
  return { targets, matches: frameMatches(result, frame), omitted: Boolean(result.omitted) };
}

function frameMatches(result, { frameId }) {
  return result.matches.map((match) => ({ ...match, frameId }));
}

async function findInFrames(browser, main, operation) {
  const targets = await observationTargets(browser, main);
  const results = await browser.runInFrames(main.tabId, targets, operation);
  const current = await observationTargets(browser, main);
  const matches = [];
  let omitted = false;
  for (const frame of targets) {
    const entry = results.find(({ documentId }) => documentId === frame.documentId);
    if (!entry?.result?.matches || !current.some(({ documentId }) => documentId === frame.documentId)) {
      if (frame.frameId === 0)
        throw new BrowserToolError('The main document changed during the search.', toolFailures.navigation);
      omitted = true;
      continue;
    }
    matches.push(...frameMatches(entry.result, frame));
    omitted ||= Boolean(entry.result.omitted);
  }
  return { targets, matches, omitted };
}

export async function readElement(context, owner, { input: { tabId, ref } }) {
  const { browser } = context;
  const main = await documentScope(context, owner, tabId);
  const entry = main.references().get(ref);
  if (!entry) throw staleRefError();
  const scope =
    entry.frameId === 0
      ? main
      : await frameScope(context, owner, { tabId, target: { ...entry, observe: entry.stable }, preparedScope: main });
  const element = await browser.runInPage(tabId, entry.documentId, { kind: 'read-ref', origin: scope.origin, ref });
  await scope.check();
  return { tabId, element, untrustedPageContent: true };
}

export async function extract(context, owner, { input: { tabId, ref, frameId, fields } }) {
  const { browser } = context;
  const main = await documentScope(context, owner, tabId);
  const { entry, target } = resolveReadTarget(main.references(), { ref, frameId });
  const scope = target ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main;
  const extraction = await browser.runInPage(tabId, entry?.documentId ?? scope.documentId, {
    kind: 'extract',
    origin: scope.origin,
    ref,
    fields,
  });
  await scope.check();
  return { tabId, ...extraction, untrustedPageContent: true };
}

export async function verify(context, owner, { input: { tabId, ref, query, frameId, condition, value } }) {
  const { browser } = context;
  const main = await documentScope(context, owner, tabId);
  const { entry, target } = resolveReadTarget(main.references(), { ref, frameId });
  const scope = target ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main;
  const request = ref ? { kind: 'verify-ref', ref, condition, value } : { kind: 'wait-probe', query };
  const result = await browser.runInPage(tabId, entry?.documentId ?? scope.documentId, {
    ...request,
    origin: scope.origin,
  });
  await scope.check();
  const scanLimited = Boolean(result.omitted);
  const conditionMet = condition === 'text_absent' ? !result.matched && !scanLimited : result.matched;
  return { tabId, condition, conditionMet, ...(scanLimited && { scanLimited }) };
}

function resolveReadTarget(refs, { ref, frameId }) {
  const entry = ref && refs.get(ref);
  if (ref && !entry) throw staleRefError();
  const target = entry?.frameId ? { ...entry, observe: entry.stable } : frameId ? { frameId } : undefined;
  return { entry, target };
}

export async function pageMetrics(context, owner, { input: { tabId } }) {
  const { browser } = context;
  const scope = await documentScope(context, owner, tabId);
  const metrics = await browser.runInPage(tabId, scope.documentId, { kind: 'page-metrics', origin: scope.origin });
  await scope.check();
  return { tabId, ...metrics };
}

// Poll often enough to catch short UI transitions without flooding the browser with probes.
const waitPollMs = 200;
// A quiet interval separates the last request in a group from a momentary gap between requests.
const quietNetworkMs = 500;
// Allows a visible asynchronous transition while keeping a default wait short.
const defaultWaitMs = 4000;

export async function waitForPage(context, owner, { input, signal }) {
  const { now } = context;
  const { tabId, until = 'present', timeoutMs = defaultWaitMs } = input;
  const tabConditions = ['url_changed', 'url_matches', 'network_idle', 'navigation_committed', 'download_complete'];
  const probe = tabConditions.includes(until)
    ? await tabWaitProbe(context, owner, { input, until })
    : await pageWaitProbe(context, owner, { input, until });
  const deadline = now() + timeoutMs;
  let limited = false;
  for (;;) {
    signal?.throwIfAborted();
    const { matched, omitted, receipt } = await probe();
    signal?.throwIfAborted();
    if (matched) return { tabId, conditionMet: true, until, ...receipt };
    limited ||= Boolean(omitted);
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await waitPoll(context, signal, Math.min(waitPollMs, remaining));
  }
  return { tabId, conditionMet: false, until, timedOut: true, scanLimited: limited };
}

async function waitPoll({ setTimer, clearTimer }, signal, delay) {
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimer(resolve, delay);
  const wake = () => resolve();
  signal?.addEventListener('abort', wake, { once: true });
  await promise;
  signal?.removeEventListener('abort', wake);
  clearTimer(timer);
}

async function tabWaitProbe(context, owner, { input, until }) {
  const { tabId } = input;
  const state = requireSharedTab(context, owner, tabId);
  const read = () => readTabDuringWait(context, owner, { tabId, until });
  const initial = await read();
  const probe = await makeTabProbe(context, { state, url: initial?.url }, { input, until });
  return async () => {
    const current = await read();
    if (!current) return { matched: false };
    if (current.state !== state) throw new Error('The tab share changed during the wait.');
    return probe(current);
  };
}

async function readTabDuringWait(context, owner, { tabId, until }) {
  try {
    return await getShared(context, owner, tabId);
  } catch (error) {
    // A process swap can briefly show a provisional about:blank before the next main document commits.
    const waitsForDocument = ['navigation_committed', 'url_matches'].includes(until);
    if (waitsForDocument && error.failure === toolFailures.navigation) return undefined;
    throw error;
  }
}

async function makeTabProbe(context, { state, url }, { input, until }) {
  if (until === 'navigation_committed')
    return navigationProbe(context.browser, input.tabId, { url, target: input.url, state });
  if (until === 'download_complete') return downloadProbe(context.files, state, input.downloadId);
  if (until === 'url_changed') {
    // The comparison URL can be any prior location, including a local file.
    const start = input.url ?? url.href;
    if (!URL.canParse(start))
      throw new BrowserToolError('Use a valid starting URL for a URL change wait.', toolFailures.navigation);
    const href = new URL(start).href;
    return (current) => ({ matched: current.url.href !== href });
  }
  if (until === 'url_matches') {
    const destination = webUrl(input.url);
    if (!destination)
      throw new BrowserToolError('Use an HTTP(S) destination URL for a URL match wait.', toolFailures.navigation);
    return (current) => {
      const matched = current.url.href === destination.href;
      return { matched, receipt: { url: safeUrl(current.url.href) } };
    };
  }
  return () => {
    const activity = state.network.read();
    return { matched: activity.pending === 0 && context.now() - activity.changedAt >= quietNetworkMs };
  };
}

async function navigationProbe(browser, tabId, { url, target, state }) {
  const destination = webUrl(target);
  if (target && !destination) throw new Error('Use an HTTP(S) destination URL for a navigation commit wait.');
  const readRoot = async (href) =>
    (await browser.frames(tabId))?.find(
      (frame) => frame.frameId === 0 && frame.documentLifecycle === 'active' && frame.url === href,
    );
  const revision = state.commitRevision;
  const start = destination || !url ? undefined : (await readRoot(url.href))?.documentId;
  return async (current) => {
    const root = await readRoot(current.url.href);
    if (!root?.documentId) return { matched: false };
    const matched = destination
      ? root.url === destination.href && current.state.committedUrl === destination.href
      : start
        ? root.documentId !== start
        : state.commitRevision !== revision;
    return { matched, receipt: { url: safeUrl(root.url) } };
  };
}

function downloadProbe(files, state, downloadId) {
  if (!state.downloadIds.has(downloadId)) throw new Error('Use a downloadId from browser_download in this shared tab.');
  return async () => {
    const { state, ...file } = await files.readDownload(downloadId);
    if (!state) throw new Error(`Download ${downloadId} is no longer available.`);
    if (state === 'interrupted') throw new Error(`Download ${downloadId} was interrupted.`);
    return { matched: state === 'complete', receipt: { downloadId, ...file } };
  };
}

async function pageWaitProbe(context, owner, { input, until }) {
  const request = pageWaitRequest(input, until);
  const matchRef = `${context.newId()}:1`;
  // A selector locator keeps looking while its document commits; a text query or stale ref stays an error.
  const retryable = Boolean(input.selector);
  let main;
  return async () => {
    try {
      main ??= await documentScope(context, owner, input.tabId);
      const target = await waitTarget(context, owner, { main, input });
      if (!target) return { matched: false };
      return await runWaitProbe(context, { main, target, request, until, matchRef });
    } catch (error) {
      if (!retryable || !documentReplaced(error)) throw error;
      main = undefined;
      return { matched: false };
    }
  };
}

async function waitTarget(context, owner, { main, input }) {
  const { entry, target } = resolveReadTarget(main.references(), input);
  if (!target) return { scope: main, documentId: entry?.documentId ?? main.documentId, frameId: 0 };
  const frames = (await context.browser.frames(main.tabId)) ?? [];
  const found = findActiveFrame(frames, target);
  if (!found) {
    if (entry) throw new Error('That embedded document is no longer active.');
    return undefined;
  }
  const scope = await frameScope(context, owner, {
    tabId: main.tabId,
    target: { ...target, documentId: found.documentId },
    preparedScope: main,
  });
  // Actions in a frame that crosses sites need the frame chain, as snapshot references already do.
  const embedded = frameChain(frames, found.documentId).some((frame) => {
    const url = webUrl(frame.url);
    return url && url.origin !== main.origin;
  });
  return { scope, documentId: found.documentId, frameId: found.frameId, embedded };
}

function findActiveFrame(frames, target) {
  return frames.find(
    (frame) =>
      frame.documentLifecycle === 'active' &&
      frame.documentId &&
      (target.documentId ? frame.documentId === target.documentId : frame.frameId === target.frameId),
  );
}

async function runWaitProbe(context, { main, target, request, until, matchRef }) {
  const { scope, documentId, frameId, embedded } = target;
  await scope.check();
  const operation = { ...request, origin: scope.origin, ...(request.kind === 'verify-selector' && { matchRef }) };
  const probe = await context.browser.runInPage(scope.tabId, documentId, operation);
  await scope.check();
  const result = until === 'absent' ? { ...probe, matched: !probe.matched && !probe.omitted } : probe;
  if (!result.matched || !result.ref) return result;
  const reference = { documentId, frameId, origin: scope.origin, embedded, label: result.label, stable: true };
  main.references().set(result.ref, reference);
  return { ...result, receipt: { ref: result.ref, label: result.label } };
}

// Only a replaced document is retried. A released frame grant or revoked host access must surface.
const replacementMessages = new Set([
  'The embedded document changed.',
  'That embedded document is no longer active.',
  'The page changed. Take a fresh snapshot.',
]);

function documentReplaced(error) {
  const { message, failure } = error;
  return replacementMessages.has(message) || failure?.code === toolFailures.navigation.code;
}

function pageWaitRequest({ query, ref, selector, value }, until) {
  if (selector) return { kind: 'verify-selector', selector, condition: until };
  if (until === 'present' || until === 'absent') return { kind: 'wait-probe', query, ref };
  return { kind: 'verify-ref', ref, condition: until, value };
}
