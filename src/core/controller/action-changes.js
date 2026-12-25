import { withBrowserDeadline } from '../browser-deadline.js';
import { safeUrl } from '../urls.js';
import { activatesControl } from './click-navigation.js';
import { documentScope, observationTargets } from './scopes.js';
import { getShared } from './sessions.js';

const watchedTools = new Set([
  'browser_check',
  'browser_click',
  'browser_drag',
  'browser_hover',
  'browser_keyboard',
  'browser_mouse',
  'browser_pointer',
  'browser_press',
  'browser_select',
  'browser_type',
  'browser_upload',
]);
// A page with many adverts can hold dozens of frames, and an action without a reference rarely changes more than a few.
const maxDocuments = 8;
// The report is an extra. A busy page may take longer to answer, and the action's own receipt should not wait for that.
const answerMs = 2000;
// The same limits as one document's report, so that several frames together stay as short.
const listLimits = { controls: 12, shown: 12, gone: 8 };
const unchanged = 'No immediate page change was observed.';
const partlyRead = 'None found, but the page was too large to compare in full.';
const unseen =
  'None yet. The tab is in the background, so the action may have worked. Check the page before repeating it.';

/**
 * Runs an action and adds what changed on the page to its receipt.
 * The report never fails the action: without an answer from the page, the receipt stays as it was.
 */
export async function withActionChanges(context, owner, { request, run }) {
  const watch = await quietly(() => startWatch(context, owner, request));
  const result = await run();
  if (!watch || !reportable(context, request, result)) return result;
  const changes = await quietly(() => finishWatch(context, owner, { request, watch }));
  return changes ? changedReceipt(result, changes) : result;
}

async function quietly(read) {
  try {
    return await read();
  } catch {
    // The page can close, navigate or stop answering at any point around an action.
    return undefined;
  }
}

function reportable({ dialogs }, { input, signal }, result) {
  return result.dispatched === true && !result.requiresDialog && !signal?.aborted && !dialogs?.observed(input.tabId);
}

async function startWatch(context, owner, { name, input }) {
  if (!context.reportChanges || !watchedTools.has(name) || input.action === 'scroll') return undefined;
  const { state } = await getShared(context, owner, input.tabId);
  const targets = await watchedDocuments(context, owner, { input, refs: state.refs });
  const answers = await askDocuments(context, input.tabId, { targets, operation: { kind: 'change-start' } });
  const watched = targets.filter((_, index) => answers[index]?.ready);
  return watched.length ? { state, targets: watched, complete: watched.length === targets.length } : undefined;
}

async function watchedDocuments(context, owner, { input, refs }) {
  const entries = [input.ref, input.targetRef].map((ref) => refs.get(ref)).filter(Boolean);
  if (entries.length && entries.every(({ frameId }) => frameId === 0)) return [entries[0]];
  const main = await documentScope(context, owner, input.tabId);
  const targets = await observationTargets(context.browser, main);
  if (!entries.length) return targets.slice(0, maxDocuments);
  return targets.filter(
    ({ frameId, documentId }) => frameId === 0 || entries.some((entry) => entry.documentId === documentId),
  );
}

function askDocuments({ browser, newId, setTimer, clearTimer }, tabId, { targets, operation }) {
  return Promise.all(
    targets.map(({ documentId, origin }) =>
      quietly(() =>
        withBrowserDeadline(
          // Each document keeps its own references, so every one of them needs a prefix of its own.
          browser.runInPage(tabId, documentId, { ...operation, origin, refPrefix: newId() }),
          'The page did not report its changes.',
          { milliseconds: answerMs, setTimeout: setTimer, clearTimeout: clearTimer },
        ),
      ),
    ),
  );
}

// The tools that activate a control have already waited for a navigation, which gave the page time to react.
function alreadyWaited({ name, input: { gesture = 'click', key, enter } }) {
  const action = { browser_click: gesture, browser_press: 'press' }[name];
  return (name === 'browser_type' && enter) || activatesControl({ action, key });
}

async function finishWatch(context, owner, { request, watch }) {
  const { tabId } = request.input;
  const { state, targets } = watch;
  await getShared(context, owner, tabId);
  const operation = { kind: 'change-report', settle: !alreadyWaited(request) };
  const answers = await askDocuments(context, tabId, { targets, operation });
  if (context.tabs.get(tabId) !== state) return undefined;
  const reports = targets.flatMap((target, index) => (answers[index] ? [{ target, ...answers[index] }] : []));
  const changes = mergeReports(reports, state.refs);
  if (Object.keys(changes).some((name) => name !== 'omitted')) return changes;
  // Without an answer from every document, "None" could hide a change.
  if (!watch.complete || reports.length < targets.length) return undefined;
  if (changes.omitted) return partlyRead;
  return reports.some(({ hidden }) => hidden) ? unseen : 'None';
}

function mergeReports(reports, refs) {
  const { title, url } = reports.find(({ target }) => target.frameId === 0)?.changes ?? {};
  const merged = { ...(title && { title }), ...(url && { url: safeUrl(url) }) };
  let omitted = reports.some(({ changes }) => changes.omitted);
  for (const [name, limit] of Object.entries(listLimits)) {
    const found = reports.flatMap(({ target, changes }) => (changes[name] ?? []).map((item) => ({ item, target })));
    omitted ||= found.length > limit;
    const kept = found.slice(0, limit);
    if (name === 'controls') registerControls(kept, refs);
    if (kept.length) merged[name] = kept.map(({ item }) => item);
  }
  return { ...merged, ...(omitted && { omitted }) };
}

function registerControls(controls, refs) {
  for (const { item, target } of controls) refs.set(item.ref, { ...target, label: item.label, stable: true });
}

function changedReceipt(result, changes) {
  if (typeof changes === 'string') return { ...result, changes };
  const { observed } = result;
  // The action looked at the page at once, and the change came a moment later.
  const corrected = observed?.endsWith(unchanged) && {
    observed: `${observed.slice(0, -unchanged.length)}The page changed after the action.`,
  };
  return { ...result, ...corrected, changes, untrustedPageContent: true };
}
