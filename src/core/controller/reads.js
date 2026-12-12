import { BrowserToolError, staleRefError, toolFailures } from '../../protocol/errors.js';
import { frameChain } from '../frame-chain.js';
import { safeUrl, webUrl } from '../urls.js';
import { allowedFrame, documentScope, frameScope, observationTargets } from './scopes.js';
import { getShared } from './sessions.js';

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
  const scope = target
    ? await frameScope(context, owner, { tabId, target: { ...target, observe: entry?.stable }, preparedScope: main })
    : main;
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
  const target = entry?.embedded ? entry : frameId ? { frameId } : undefined;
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
  const { now, setTimer } = context;
  const { tabId, until = 'present', timeoutMs = defaultWaitMs } = input;
  const probe = ['url_changed', 'network_idle'].includes(until)
    ? await tabWaitProbe(context, owner, { input, until })
    : await pageWaitProbe(context, owner, { input, until });
  const deadline = now() + timeoutMs;
  let limited = false;
  do {
    signal?.throwIfAborted();
    const { matched, omitted } = await probe();
    if (matched) return { tabId, conditionMet: true, until };
    limited ||= Boolean(omitted);
    await new Promise((resolve) => setTimer(resolve, Math.min(waitPollMs, Math.max(0, deadline - now()))));
  } while (now() < deadline);
  return { tabId, conditionMet: false, until, timedOut: true, scanLimited: limited };
}

async function tabWaitProbe(context, owner, { input, until }) {
  const { tabId } = input;
  const { state, url } = await getShared(context, owner, tabId);
  const start = input.url ?? url.href;
  return async () => {
    const current = await getShared(context, owner, tabId);
    if (current.state !== state) throw new Error('The tab share changed during the wait.');
    if (until === 'url_changed') return { matched: current.url.href !== start };
    const activity = state.network.read();
    return { matched: activity.pending === 0 && context.now() - activity.changedAt >= quietNetworkMs };
  };
}

async function pageWaitProbe(context, owner, { input, until }) {
  const { tabId, query, ref, value } = input;
  const { browser } = context;
  const main = await documentScope(context, owner, tabId);
  const { entry, target } = resolveReadTarget(main.references(), input);
  const scope = target ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main;
  const documentId = entry?.documentId ?? scope.documentId;
  const presence = until === 'present' || until === 'absent';
  const request = presence ? { kind: 'wait-probe', query, ref } : { kind: 'verify-ref', ref, condition: until, value };
  return async () => {
    await scope.check();
    const probe = await browser.runInPage(tabId, documentId, { ...request, origin: scope.origin });
    await scope.check();
    return until === 'absent' ? { ...probe, matched: !probe.matched && !probe.omitted } : probe;
  };
}
