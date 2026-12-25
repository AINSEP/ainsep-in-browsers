import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { untilPageAbort, withBrowserDeadline } from '../browser-deadline.js';
import { dismissPhrases } from '../dismiss-phrases.js';
import { act } from './actions.js';
import { documentLifetime } from './native-tools.js';
import { documentScope, frameScope, observationTargets, referenceScope } from './scopes.js';

// A preference panel can regenerate control refs on every click. Stop before those clicks become an unbounded loop.
// Long consent lists can hold dozens of switches, so the bound stays well above them.
const maxDismissSteps = 50;

async function dismissalTargets(context, owner, input) {
  const { tabId, ref, frameId } = input;
  if (ref) {
    const { main, scope, entry } = await referenceScope(context, owner, input);
    if (frameId !== undefined && entry.frameId !== frameId)
      throw new Error('The dismissal ref belongs to another frame.');
    return { main, targets: [{ entry, scope }] };
  }
  const main = await documentScope(context, owner, tabId);
  const frames = await observationTargets(context.browser, main);
  const entries = frames.filter((frame) => frameId === undefined || frame.frameId === frameId);
  if (!entries.length) throw new Error('The dismissal frame is unavailable.');
  const targets = entries.map((entry) => ({ entry, scope: entry.frameId === 0 ? main : undefined }));
  return { main, targets };
}

// A navigating ad frame replaces the tab's refs. Dismissal reads the current refs, so only the document must stay.
function checkDocumentOnly(context, owner, main) {
  const { tabId, documentId, documentSignal } = main;
  main.check = async () => {
    const current = await documentScope(context, owner, tabId);
    documentSignal.throwIfAborted();
    if (current.documentId !== documentId)
      throw new BrowserToolError('The page or session changed.', toolFailures.navigation);
  };
}

async function scanDismissal(context, state, options) {
  const { main, target, kind, choice } = state;
  const signal = documentLifetime(main, state.signal);
  const { entry, scope } = target;
  const { tabId } = main;
  signal.throwIfAborted();
  await scope?.check();
  const result = await context.browser.runInPage(tabId, entry.documentId, {
    kind: 'dismiss-scan',
    origin: entry.origin,
    matchRef: `${context.newId()}:1`,
    overlayRef: `${context.newId()}:1`,
    phrases: dismissPhrases,
    ...options,
    dismissKind: kind,
    choice,
  });
  signal.throwIfAborted();
  return result;
}

function dismissalReceipt(state, result) {
  return { tabId: state.main.tabId, steps: state.steps, untrustedPageContent: true, ...result };
}

async function dismissControl(context, owner, { state, control, overlay }) {
  const { ref, label, type } = control;
  const escape = type === 'escape';
  const { main, target, signal } = state;
  const consentSave = type === 'save' && { overlay, phrases: dismissPhrases };
  const input = {
    tabId: main.tabId,
    ref,
    ...(escape && { key: 'Escape' }),
    ...(consentSave && { consentSave }),
  };
  const name = escape ? 'browser_press' : 'browser_click';
  // A sibling frame's navigation empties the refs, so store this one only now. That would also restore it after a
  // reload, so first make sure the scanned document is still there.
  await target.scope.check();
  main.references().set(ref, { ...target.entry, stable: true });
  const result = await act(context, owner, { name, input, signal });
  state.steps.push({ action: escape ? 'press' : 'click', label, dispatched: result.dispatched });
  return {
    sent: result.dispatched === true && !result.requiresDialog && !result.navigated,
    ...(result.leftOn && { leftOn: result.leftOn }),
  };
}

// Rejecting can reload the page before the outcome is read. The clicks happened, so the caller still needs the steps.
function reloadedAfterClick({ main, signal, steps }) {
  return main.documentSignal.aborted && steps.length > 0 && !signal?.aborted;
}

async function performDismissal(context, owner, state) {
  const { kind, choice } = state.initial;
  const base = { kind, choice, found: true };
  try {
    return await dismissalSteps(context, owner, { state, base });
  } catch (error) {
    if (!reloadedAfterClick(state)) throw error;
    // The signal keeps the reload as its reason even if the tab was released afterwards. This throws for a release.
    state.main.references();
    const observed = 'The page changed after the dismissal click. Inspect it to confirm the banner is gone.';
    return dismissalReceipt(state, { ...base, dismissed: false, verified: false, observed });
  }
}

async function dismissalSteps(context, owner, { state, base }) {
  const { initial } = state;
  const { kind, choice } = base;
  const seen = new Set();
  let outcome = initial;
  let preferences = false;
  while (outcome.control && state.steps.length < maxDismissSteps) {
    const { control, overlay } = outcome;
    const { ref, label, type } = control;
    const selection = type === 'optional' ? ref : `${type}:${label}`;
    if (seen.has(selection)) break;
    seen.add(selection);
    const delivery = await dismissControl(context, owner, { state, control, overlay });
    if (!delivery.sent)
      return dismissalReceipt(state, {
        ...base,
        dismissed: false,
        verified: false,
        ...remainingChoices({ ...outcome, ...delivery }),
      });
    if (!['manage', 'optional'].includes(type)) {
      return verifiedDismissal(context, state, {
        base,
        outcome: { ...outcome, ...delivery },
        overlay,
        preferences,
        type,
      });
    }
    preferences ||= type === 'manage';
    outcome = await scanDismissal(context, { ...state, kind, choice }, { preferences });
  }
  return unresolvedDismissal(state, { base, outcome });
}

function unresolvedDismissal(state, { base, outcome }) {
  const exhausted = state.steps.length === maxDismissSteps && outcome.control;
  return dismissalReceipt(state, {
    ...base,
    dismissed: false,
    verified: false,
    ...remainingChoices(outcome),
    ...(exhausted && { observed: 'Dismissal reached its step limit. Inspect the remaining controls.' }),
  });
}

async function verifiedDismissal(context, state, { base, outcome, overlay, preferences, type }) {
  const dismissed = await verifyDismissal(context, state, overlay);
  const unresolved =
    !dismissed && type === 'save'
      ? await scanDismissal(context, { ...state, kind: base.kind, choice: base.choice }, { preferences })
      : outcome;
  const remaining = remainingChoices(unresolved);
  return dismissalReceipt(state, {
    ...base,
    dismissed,
    verified: dismissed && !remaining.leftOn,
    ...remaining,
  });
}

function remainingChoices({ leftOn }) {
  return leftOn?.length ? { leftOn } : {};
}

async function verifyDismissal({ browser }, { main, target, signal }, ref) {
  const { documentId, origin } = target.entry;
  await target.scope.check();
  signal?.throwIfAborted();
  const result = await browser.runInPage(main.tabId, documentId, { kind: 'dismiss-gone', origin, ref });
  return result.gone;
}

async function scanTarget(context, state, { owner, ref, requested }) {
  const { main, target, signal } = state;
  if (target.entry.frameId === 0) return scanDismissal(context, state, { ref });
  const controller = new AbortController();
  const lifetime = documentLifetime(main, signal);
  const active = AbortSignal.any([lifetime, controller.signal]);
  try {
    return await withBrowserDeadline(
      untilPageAbort(scanChild(context, { ...state, signal: active }, { owner, ref }), active),
      'The dismissal frame did not answer.',
      { setTimeout: context.setTimer, clearTimeout: context.clearTimer },
    );
  } catch (error) {
    lifetime.throwIfAborted();
    if (requested) throw error;
    await main.check();
    return { found: false };
  } finally {
    controller.abort();
  }
}

async function scanChild(context, state, { owner, ref }) {
  const { main, target } = state;
  target.scope ??= await frameScope(context, owner, { tabId: main.tabId, target: target.entry, preparedScope: main });
  return scanDismissal(context, state, { ref });
}

export async function dismiss(context, owner, { input, signal }) {
  const { main, targets } = await dismissalTargets(context, owner, input);
  checkDocumentOnly(context, owner, main);
  const { kind = 'auto', choice, ref } = input;
  const run = { main, kind, choice, signal, steps: [] };
  const request = { owner, ref, requested: Boolean(ref) || input.frameId !== undefined };
  const scan = async (target) => ({ target, initial: await scanTarget(context, { ...run, target }, request) });
  const [first, ...rest] = targets;
  const head = await scan(first);
  // Frames are scanned together, so several stalled ones cost one deadline. Their order still decides the choice.
  const scanned = head.initial.control ? [head] : [head, ...(await Promise.all(rest.map(scan)))];
  const match = scanned.find(({ initial }) => initial.control) ?? scanned.find(({ initial }) => initial.found);
  if (match) return performDismissal(context, owner, { ...run, ...match });
  return dismissalReceipt(run, { found: false, dismissed: false, verified: false });
}
