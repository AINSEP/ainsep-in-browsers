import { frameChain } from '../frame-chain.js';
import { safeUrl, webUrl } from '../urls.js';
import { allowedFrame, documentScope, frameScope } from './scopes.js';
import { getShared } from './sessions.js';

const snapshotBudget = 4_600;
const encoder = new TextEncoder();

export async function snapshot(context, owner, { input: { tabId, includeText = false } }) {
  const { tabs, browser, newId } = context;
  const { state, url } = await getShared(context, owner, tabId);
  const refs = new Map();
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
  if (tabs.get(tabId) !== state || state.refs !== refs) throw new Error('The page changed during the snapshot.');
}

function selectSnapshotFrames(candidates, state, url) {
  const main = candidates.find(
    (frame) => frame.frameId === 0 && frame.documentLifecycle === 'active' && frame.documentId,
  );
  if (!main || new URL(main.url).href !== url.href) throw new Error('The page is still changing. Try a new snapshot.');
  const eligible = candidates.filter(
    (frame) =>
      frame !== main &&
      frame.documentId &&
      frameChain(candidates, frame.documentId).at(-1)?.documentId === main.documentId &&
      allowedFrame(state, frame, main),
  );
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
    });
    result.elements.push(element);
  }
  return result;
}

export async function find(context, owner, { input: { tabId, query, frameId } }) {
  const { browser, tabs } = context;
  const scope = frameId
    ? await frameScope(context, owner, { tabId, target: { frameId } })
    : await documentScope(context, owner, tabId);
  const { matches, ...facts } = await browser.runInPage(tabId, scope.documentId, {
    kind: 'read-find',
    origin: scope.origin,
    query,
  });
  await scope.check();
  const refs = tabs.get(tabId).refs;
  return {
    tabId,
    untrustedPageContent: true,
    ...facts,
    matches: matches.map(({ ref, ...match }) => (ref && refs.has(ref) ? { ...match, ref } : match)),
  };
}

export async function readElement(context, owner, { input: { tabId, ref } }) {
  const { browser, tabs } = context;
  const main = await documentScope(context, owner, tabId);
  const entry = tabs.get(tabId)?.refs.get(ref);
  if (!entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
  const scope = entry.embedded ? await frameScope(context, owner, { tabId, target: entry, preparedScope: main }) : main;
  const element = await browser.runInPage(tabId, entry.documentId, { kind: 'read-ref', origin: scope.origin, ref });
  await scope.check();
  return { tabId, element, untrustedPageContent: true };
}

export async function extract(context, owner, { input: { tabId, ref, frameId, fields } }) {
  const { browser, tabs } = context;
  const main = await documentScope(context, owner, tabId);
  const { entry, target } = resolveReadTarget(tabs, { tabId, ref, frameId });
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
  const { browser, tabs } = context;
  const main = await documentScope(context, owner, tabId);
  const { entry, target } = resolveReadTarget(tabs, { tabId, ref, frameId });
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

function resolveReadTarget(tabs, { tabId, ref, frameId }) {
  const entry = ref && tabs.get(tabId)?.refs.get(ref);
  if (ref && !entry) throw new Error('Stale or unknown element reference. Take a fresh snapshot.');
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

export async function waitForPage(
  context,
  owner,
  { input: { tabId, query, ref, frameId, until = 'present', timeoutMs = 4000 }, signal },
) {
  const { browser, tabs, now, setTimer } = context;
  const main = await documentScope(context, owner, tabId);
  const { entry, target } = resolveReadTarget(tabs, { tabId, ref, frameId });
  const scope = target ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main;
  const documentId = entry?.documentId ?? scope.documentId;
  const deadline = now() + timeoutMs;
  let limited = false;
  do {
    signal?.throwIfAborted();
    await scope.check();
    const probe = await browser.runInPage(tabId, documentId, { kind: 'wait-probe', origin: scope.origin, query, ref });
    await scope.check();
    const matched = matchesWaitCondition(probe, until);
    if (matched) return { tabId, conditionMet: true, until };
    limited ||= Boolean(probe.omitted);
    await new Promise((resolve) => setTimer(resolve, Math.min(200, Math.max(0, deadline - now()))));
  } while (now() < deadline);
  return { tabId, conditionMet: false, until, timedOut: true, scanLimited: limited };
}

function matchesWaitCondition(probe, until) {
  return probe.matched === (until === 'present') && (until === 'present' || !probe.omitted);
}
