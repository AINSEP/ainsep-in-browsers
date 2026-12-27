import { BrowserToolError, staleRefError, toolFailures } from '../../protocol/errors.js';
import { withBrowserDeadline, withReadDeadline } from '../browser-deadline.js';
import { summarizeVitals } from '../performance-summary.js';
import { matchesUrl, safeUrl, webUrl } from '../urls.js';
import { presentGenerated } from './generated-files.js';
import { changeHighlight } from './highlight.js';
import { collectRecords, replyPart } from './collect.js';
import { waitForStartedDownload } from './download-watches.js';
import { assertPageLoaded } from './load-failures.js';
import { childTarget, documentScope, frameScope, observationTargets, referenceScope } from './scopes.js';
import { getShared, requireSharedTab } from './sessions.js';
import { probePageText, textIsAbsent, unreadReceipt } from './text-probe.js';

const snapshotBudget = 4_600;
// The outline covers the main document and the five most relevant frames that hold something to use.
const snapshotFrames = 6;
// One frame that is stalled or still loading must not hold up the outline of the rest of the page.
const frameReadMs = 1000;
// Enough for an embedded form or widget, while several frames still share one outline.
const childElements = 10;
const encoder = new TextEncoder();

export async function snapshot(context, owner, { input: { tabId, includeText = false } }) {
  const { tabs, browser, newId } = context;
  const { state, url } = await getShared(context, owner, tabId);
  const refs = new Map([...state.refs].filter(([, entry]) => entry.stable));
  const identity = { state, refs };
  state.refs = refs;
  const candidates = (await browser.frames(tabId)) ?? [];
  const { main, children } = selectSnapshotFrames(candidates, url);
  assertSnapshotCurrent(tabs, tabId, identity);
  const outline = (frame, maxElements) =>
    browser.runInPage(tabId, frame.documentId, {
      kind: 'snapshot',
      origin: frame.origin,
      snapshotId: newId(),
      includeText,
      maxElements,
    });
  const reads = [await outline(main, 40)]; // The main document gets most of the outline's space.
  assertSnapshotCurrent(tabs, tabId, identity);
  reads.push(...(await Promise.all(children.map((frame) => readSnapshotChild(context, frame, outline)))));
  assertSnapshotCurrent(tabs, tabId, identity);
  const frames = packSnapshot(reads, [main, ...children], { includeText, refs });
  if (state.highlight && !refs.has(state.highlight.ref)) await state.developer.features.disposer('highlight')?.();
  return { tabId, untrustedPageContent: true, frames, skippedFrames: candidates.length - frames.length };
}

async function readSnapshotChild({ browser, setTimer, clearTimer }, frame, outline) {
  try {
    if (!(await browser.hasAccess(new URL(frame.site)))) return undefined;
    const read = await withBrowserDeadline(outline(frame, childElements), 'The frame did not answer.', {
      milliseconds: frameReadMs,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    });
    // Tracking frames and empty adverts would otherwise crowd out a frame with a form.
    return frame.embedded && !read.elements.length && !read.text ? undefined : read;
  } catch {
    // The frame navigated, closed, refused the script or did not answer, so the reply counts it as skipped.
    return undefined;
  }
}

function packSnapshot(reads, selected, { includeText, refs }) {
  const budget = { remaining: snapshotBudget };
  const frames = [];
  for (const [index, read] of reads.entries()) {
    const result = read && packSnapshotFrame(read, selected[index], { includeText, budget, refs });
    if (result) frames.push(result);
    if (frames.length === snapshotFrames) break;
  }
  return frames;
}

function assertSnapshotCurrent(tabs, tabId, { state, refs }) {
  if (tabs.get(tabId) !== state || state.refs !== refs)
    throw new BrowserToolError('The page changed during the snapshot.', toolFailures.navigation);
}

function selectSnapshotFrames(candidates, url) {
  const main = candidates.find(
    (frame) => frame.frameId === 0 && frame.documentLifecycle === 'active' && frame.documentId,
  );
  if (!main || new URL(main.url).href !== url.href)
    throw new BrowserToolError('The page is still changing. Try a new snapshot.', toolFailures.navigation);
  const root = { ...main, origin: url.origin, site: url.origin, embedded: false };
  const children = candidates
    .filter((frame) => frame !== main)
    .map((frame) => childTarget(candidates, frame, root))
    .filter(Boolean);
  // The page's own frames come first when there are more frames than the outline can hold.
  const foreign = ({ site }) => Number(site !== url.origin);
  children.sort((a, b) => foreign(a) - foreign(b));
  return { main: root, children };
}

function packSnapshotFrame(read, frame, { includeText, budget, refs }) {
  const result = {
    frameId: frame.frameId,
    url: safeUrl(frame.url) || frame.url,
    title: read.title,
    elements: [],
    omitted: read.omitted,
  };
  // The page's own text matters more than the text of any one frame.
  if (includeText) result.text = read.text.slice(0, frame.frameId === 0 ? 1100 : 160);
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
      origin: frame.origin,
      site: frame.site,
      embedded: frame.embedded,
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
  const { tabId, query, pattern } = input;
  const main = await documentScope(context, owner, tabId);
  const registry = main.references();
  const operation = pattern ? { kind: 'pattern-find', pattern } : { kind: 'rank-find', query };
  const read = await findMatches(context, owner, { main, registry, input, operation });
  await main.check();
  if (!pattern) read.matches.sort((a, b) => b.score - a.score);
  const matches = read.matches.slice(0, findResults);
  for (const { ref, frameId, label } of matches) {
    const frame = read.targets.find((candidate) => candidate.frameId === frameId);
    if (ref) registry.set(ref, { ...frame, label, stable: true });
  }
  const cut = Boolean(pattern) && read.matches.length > matches.length; // Each frame can fill the reply by itself.
  const best = pattern ? undefined : clearWinner(matches);
  return { tabId, untrustedPageContent: true, matches, ...(best && { best }), omitted: read.omitted || cut };
}

function clearWinner([first, second]) {
  return first?.ref && first.score - (second?.score ?? 0) >= winningMargin ? first : undefined;
}

async function findMatches(context, owner, { main, registry, input, operation }) {
  const { ref, frameId } = input;
  if (!ref && frameId === undefined) return findInFrames(context.browser, main, operation);
  const scoped = { ...operation, ref, snapshotId: context.newId() };
  return findInScope(context, owner, { main, ...resolveReadTarget(registry, input), operation: scoped });
}

async function findInScope(context, owner, { main, target, entry, operation }) {
  const { tabId } = main;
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

export async function readElement(context, owner, { input, signal }) {
  const { tabId, ref, styles, pseudo, highlight } = input;
  const target = await referenceScope(context, owner, input);
  const { scope } = target;
  const read = await context.browser.runInPage(tabId, target.entry.documentId, {
    kind: 'read-ref',
    origin: scope.origin,
    ref,
    ...(styles && { styles, pseudo }),
  });
  await scope.check();
  const changed = highlight ? await changeHighlight(context, target, { input, signal }) : undefined;
  const { element, ...details } = styles ? read : { element: read };
  const summary = { tabId, element, ...changed, untrustedPageContent: true };
  if (!styles) return summary;
  return presentGenerated(context, owner, {
    result: { ...summary, ...details },
    summary,
    filename: `computed-styles-${context.now()}`,
    maxBytes: 64 * 1024, // The companion writes the result as text and structured MCP content.
  });
}

export async function extract(context, owner, { input, signal }) {
  const { tabId, ref, frameId, fields } = input;
  const { browser, artifacts, now } = context;
  const main = await documentScope(context, owner, tabId);
  const { entry, target } = resolveReadTarget(main.references(), { ref, frameId });
  const scope = target ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main;
  const run = (operation) =>
    browser.runInPage(tabId, entry?.documentId ?? scope.documentId, { ...operation, origin: scope.origin, ref });
  const extraction = input.scroll
    ? await collectRecords({ run, now, check: scope.check, signal }, input)
    : await run({ kind: 'extract', fields });
  await scope.check();
  const fileId = saveExtraction(artifacts, owner, { tabId, extraction, now });
  return { tabId, ...(input.scroll ? replyPart(extraction) : extraction), fileId, untrustedPageContent: true };
}

// Keep the extraction results as an artifact so later steps can read or re-export them as CSV or Markdown.
function saveExtraction(artifacts, owner, { tabId, extraction, now }) {
  const text = JSON.stringify({
    fields: extraction.fields,
    omitted: extraction.omitted,
    omissions: extraction.omissions,
  });
  return artifacts.add(owner, {
    name: `extraction-${now()}.json`,
    mimeType: 'application/json',
    source: 'extraction',
    tabId,
    chunks: [new TextEncoder().encode(text)],
  }).id;
}

export async function verify(context, owner, { input: { tabId, ref, query, frameId, condition, value } }) {
  const main = await documentScope(context, owner, tabId);
  const request = ref ? { kind: 'verify-ref', ref, condition, value } : { kind: 'wait-probe', query };
  const probe = await pageProbe(context, owner, { main, input: { tabId, ref, query, frameId }, request });
  const result = await probe();
  const scanLimited = Boolean(result.omitted);
  const conditionMet = condition === 'text_absent' ? textIsAbsent(result) : result.matched;
  return { tabId, condition, conditionMet, ...(scanLimited && { scanLimited }), ...unreadReceipt(result) };
}

// Text without a reference or frame can be anywhere on the page. Other probes read one document.
async function pageProbe(context, owner, { main, input, request }) {
  const { tabId, query, ref, frameId } = input;
  if (!ref && frameId === undefined) return (signal) => probePageText(context, main, { query, signal });
  const { entry, target } = resolveReadTarget(main.references(), input);
  const scope = target ? await frameScope(context, owner, { tabId, target, preparedScope: main }) : main;
  const documentId = entry?.documentId ?? scope.documentId;
  return async (signal) => {
    await scope.check();
    signal?.throwIfAborted();
    const result = await context.browser.runInPage(tabId, documentId, { ...request, origin: scope.origin });
    signal?.throwIfAborted();
    await scope.check();
    return result;
  };
}

function resolveReadTarget(refs, { ref, frameId }) {
  const entry = ref && refs.get(ref);
  if (ref && !entry) throw staleRefError();
  const target = entry?.frameId ? entry : frameId ? { frameId } : undefined;
  return { entry, target };
}

export async function pageMetrics(context, owner, { input: { tabId, vitals } }) {
  const { browser } = context;
  const scope = await documentScope(context, owner, tabId);
  const metrics = await browser.runInPage(tabId, scope.documentId, { kind: 'page-metrics', origin: scope.origin });
  const observation = vitals && (await context.performance.metrics(scope));
  await scope.check();
  return {
    tabId,
    ...metrics,
    ...(observation && { vitals: summarizeVitals(observation), untrustedPageContent: true }),
  };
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
  const deadline = now() + timeoutMs;
  if (until === 'download_started') return waitForStartedDownload(context, owner, { input, signal, deadline });
  const timeout = new Error('The page wait timed out.');
  const read = (run) => withReadDeadline(context, { deadline, signal, timeout }, run);
  let limited = false;
  let result = { matched: false };
  try {
    const probe = await read(() => waitProbe(context, owner, { input, until }));
    for (;;) {
      result = await read(probe);
      if (result.matched) return { tabId, conditionMet: true, until, ...result.receipt };
      limited ||= Boolean(result.omitted);
      const remaining = deadline - now();
      if (remaining <= 0) break;
      await waitPoll(context, signal, Math.min(waitPollMs, remaining));
    }
  } catch (error) {
    if (error !== timeout) throw error;
  }
  return { tabId, conditionMet: false, until, timedOut: true, scanLimited: limited, ...unreadReceipt(result) };
}

const documentConditions = ['navigation_committed', 'url_matches'];
const tabConditions = ['url_changed', 'url_matches', 'network_idle', 'navigation_committed', 'download_complete'];

async function waitProbe(context, owner, { input, until }) {
  if (tabConditions.includes(until)) return tabWaitProbe(context, owner, { input, until });
  if (input.selector) return selectorWaitProbe(context, owner, { input, until });
  return pageWaitProbe(context, owner, { input, until });
}

async function waitPoll({ setTimer, clearTimer }, signal, delay) {
  signal?.throwIfAborted();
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
    if (documentConditions.includes(until)) await assertPageLoaded(context, tabId);
    return probe(current);
  };
}

async function readTabDuringWait(context, owner, { tabId, until }) {
  try {
    return await getShared(context, owner, tabId);
  } catch (error) {
    // A process swap can briefly show a provisional about:blank before the next main document commits.
    if (documentConditions.includes(until) && error.failure === toolFailures.navigation) return undefined;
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
      throw new BrowserToolError(
        'Use a destination URL the browser allows for a URL match wait.',
        toolFailures.navigation,
      );
    return (current) => {
      const { href } = current.url;
      return { matched: matchesUrl(destination.href, href), receipt: { url: safeUrl(href) } };
    };
  }
  // The browser can report a request shortly after the page starts it. Quiet time from before this wait would hide
  // that request, so the whole interval must pass during the wait.
  const startedAt = context.now();
  return () => {
    const activity = state.network.read();
    const quietSince = Math.max(activity.changedAt, startedAt);
    const matched = activity.pending === 0 && context.now() - quietSince >= quietNetworkMs;
    return { matched, receipt: activity.streams ? { openRequests: activity.streams } : {} };
  };
}

async function navigationProbe(browser, tabId, { url, target, state }) {
  const destination = webUrl(target);
  if (target && !destination) throw new Error('Use a destination URL the browser allows for a navigation commit wait.');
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
      : // During a process swap Firefox can list a provisional document that still has the old URL, so an ID that
        // changed without a commit is not a navigation.
        state.commitRevision !== revision && root.documentId !== start;
    return { matched, receipt: { url: safeUrl(root.url) } };
  };
}

function downloadProbe(files, state, downloadId) {
  if (!state.downloadIds.has(downloadId))
    throw new Error('Use a downloadId from browser_download or a click receipt in this shared tab.');
  return async () => {
    const { state, ...file } = await files.readDownload(downloadId);
    if (!state) throw new Error(`Download ${downloadId} is no longer available.`);
    if (state === 'interrupted') throw new Error(`Download ${downloadId} was interrupted.`);
    return { matched: state === 'complete', receipt: { downloadId, ...file } };
  };
}

async function pageWaitProbe(context, owner, { input, until }) {
  const main = await documentScope(context, owner, input.tabId);
  const probe = await pageProbe(context, owner, { main, input, request: pageWaitRequest(input, until) });
  if (until !== 'absent') return probe;
  return async (signal) => {
    const result = await probe(signal);
    return { ...result, matched: textIsAbsent(result) };
  };
}

// A selector can start matching after its page or frame commits, so every poll finds the current document again.
function selectorWaitProbe(context, owner, { input: { tabId, selector, frameId }, until }) {
  const matchRef = `${context.newId()}:1`;
  const operation = { kind: 'verify-selector', selector, condition: until, matchRef };
  return async (signal) => {
    try {
      const main = await documentScope(context, owner, tabId);
      const target = await selectorWaitTarget(context, owner, { main, frameId });
      // A control in a missing frame is as hidden as a missing control.
      if (!target) return { matched: until === 'hidden' };
      signal.throwIfAborted();
      return await probeSelector(context, { main, target }, { operation, signal });
    } catch (error) {
      if (error.failure !== toolFailures.navigation) throw error;
      return { matched: false };
    }
  };
}

async function selectorWaitTarget(context, owner, { main, frameId }) {
  if (!frameId) return { scope: main, frameId: 0, site: main.site, embedded: false };
  const frames = (await context.browser.frames(main.tabId)) ?? [];
  const frame = frames.find((entry) => entry.frameId === frameId && entry.documentLifecycle === 'active');
  if (!frame?.documentId) return undefined;
  const { documentId } = frame;
  const scope = await frameScope(context, owner, { tabId: main.tabId, target: { documentId }, preparedScope: main });
  return { scope, frameId, site: scope.site, embedded: scope.embedded };
}

async function probeSelector({ browser }, { main, target }, { operation, signal }) {
  const { scope, ...frame } = target;
  const { tabId, documentId, origin } = scope;
  let probe;
  try {
    probe = await browser.runInPage(tabId, documentId, { ...operation, origin });
  } catch (error) {
    // Browsers word a vanished document differently, so let the scope report whether it was replaced.
    signal.throwIfAborted();
    await scope.check();
    throw error;
  }
  signal.throwIfAborted();
  await scope.check();
  signal.throwIfAborted();
  const { matched, ref, label } = probe;
  if (!ref) return { matched };
  main.references().set(ref, { ...frame, documentId, origin, label, stable: true });
  return { matched, receipt: { ref, label } };
}

function pageWaitRequest({ query, ref, value }, until) {
  if (until === 'present' || until === 'absent') return { kind: 'wait-probe', query, ref };
  return { kind: 'verify-ref', ref, condition: until, value };
}
