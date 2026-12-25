import { dismissPhrases } from '../dismiss-phrases.js';
import { act } from './actions.js';
import { documentScope, frameScope, observationTargets, referenceScope } from './scopes.js';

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

async function scanDismissal(context, state, options) {
  const { main, target, signal, kind, choice } = state;
  const { entry, scope } = target;
  const { tabId } = main;
  signal?.throwIfAborted();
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
  if (result.control) main.references().set(result.control.ref, { ...entry, stable: true });
  return result;
}

function dismissalReceipt(state, result) {
  return { tabId: state.main.tabId, steps: state.steps, untrustedPageContent: true, ...result };
}

async function dismissControl(context, owner, { state, control, overlay }) {
  const { ref, label, type } = control;
  const escape = type === 'escape';
  const { main, signal } = state;
  const consentSave = type === 'save' && { overlay, phrases: dismissPhrases };
  const input = {
    tabId: main.tabId,
    ref,
    dismissal: true,
    ...(escape && { key: 'Escape' }),
    ...(consentSave && { consentSave }),
  };
  const name = escape ? 'browser_press' : 'browser_click';
  const result = await act(context, owner, { name, input, signal });
  state.steps.push({ action: escape ? 'press' : 'click', label, dispatched: result.dispatched });
  return {
    sent: result.dispatched === true && !result.requiresDialog && !result.navigated,
    ...remainingChoices(result),
  };
}

async function performDismissal(context, owner, state) {
  const { initial } = state;
  const { kind, choice } = initial;
  const base = { kind, choice, found: true };
  const seen = new Set();
  let outcome = initial;
  let preferences = false;
  while (outcome.control) {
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
      return verifiedDismissal(context, state, { base, outcome, overlay, preferences, type });
    }
    preferences ||= type === 'manage';
    outcome = await scanDismissal(context, { ...state, kind, choice }, { preferences });
  }
  return dismissalReceipt(state, { ...base, dismissed: false, verified: false, ...remainingChoices(outcome) });
}

async function verifiedDismissal(context, state, { base, outcome, overlay, preferences, type }) {
  const dismissed = await verifyDismissal(context, state, overlay);
  const unresolved =
    !dismissed && type === 'save'
      ? await scanDismissal(context, { ...state, kind: base.kind, choice: base.choice }, { preferences })
      : outcome;
  return dismissalReceipt(state, {
    ...base,
    dismissed,
    verified: dismissed,
    ...(!dismissed && remainingChoices(unresolved)),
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

export async function dismiss(context, owner, { input, signal }) {
  const { main, targets } = await dismissalTargets(context, owner, input);
  const { kind = 'auto', choice, ref } = input;
  const steps = [];
  let unresolved;
  for (const target of targets) {
    target.scope ??= await frameScope(context, owner, { tabId: main.tabId, target: target.entry, preparedScope: main });
    const state = { main, target, kind, choice, signal, steps };
    const initial = await scanDismissal(context, state, { ref });
    if (initial.control) return performDismissal(context, owner, { ...state, initial });
    if (initial.found) unresolved ??= { ...state, initial };
  }
  if (unresolved) return performDismissal(context, owner, unresolved);
  return dismissalReceipt({ main, steps }, { found: false, dismissed: false, verified: false });
}
