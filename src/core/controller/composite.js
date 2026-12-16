import { BrowserToolError, toolErrorFields, toolFailures } from '../../protocol/errors.js';
import { maxCompoundReceiptBytes } from '../../protocol/limits.js';
import { actionNames } from './actions.js';
import { assertNoObservedDialog, documentScope, frameScope } from './scopes.js';

const encoder = new TextEncoder();
// A modal dialog blocks the renderer until it closes, so bound a field write and its scope check together.
const fillResponseMs = 10_000;

/** @param {{signal?: AbortSignal, checkpoint?: Function, continueOnError?: boolean}} [options] */
export async function batch(run, steps, options = {}) {
  const { signal, checkpoint, continueOnError } = options;
  const entries = [];
  let complete = true;
  for (const step of steps) {
    if (signal?.aborted) return { complete: false, entries, failedTool: step.name, error: signal.reason.message };
    const outcome = await runStep(run, step, signal);
    // A fail-fast reply keeps the failure at the top level and preserves earlier receipts.
    if (!continueOnError && Object.hasOwn(outcome.entry, 'error'))
      return { complete: false, entries, ...outcome.failure };
    entries.push(outcome.entry);
    checkpoint?.(entries.length, outcome.entry);
    if (!outcome.failure) continue;
    complete = false;
    if (!continueOnError) return { complete, entries, ...outcome.failure };
  }
  return { complete, entries };
}

async function runStep(run, { name, arguments: args }, signal) {
  try {
    const result = await run(name, args, signal);
    const entry = batchReceipt(name, result);
    const failure = stopsBatch(name, args, result) ? { status: 'inspect_before_continuing' } : undefined;
    return { entry, failure };
  } catch (error) {
    const failure = toolErrorFields(error);
    return { entry: { name, ...failure }, failure: { failedTool: name, ...failure } };
  }
}

function batchReceipt(name, result) {
  const bytes = encoder.encode(JSON.stringify(result)).length;
  return { name, ...(bytes <= maxCompoundReceiptBytes ? { result } : { omitted: true, tabId: result.tabId }) };
}

function stopsBatch(name, args, result) {
  return (
    (name === 'browser_check' && result.checked !== args.checked) ||
    name === 'browser_navigate' ||
    name === 'browser_history' ||
    result.dispatched === 'queued' ||
    result.dispatched === 'unknown' ||
    result.conditionMet === false ||
    result.requiresDialog
  );
}

async function preflightForm(context, owner, { input: { tabId, fields }, scope, signal }) {
  const { browser } = context;
  // Each field tool reaches act() through dispatchTabTool; a native or gesture kind would route elsewhere.
  const fieldTools = { text: 'browser_type', select: 'browser_select', check: 'browser_check' };
  const refs = scope.references();
  const prepared = [];
  for (const { ref, kind, ...value } of fields) {
    signal?.throwIfAborted();
    const entry = refs.get(ref);
    if (!entry)
      throw new BrowserToolError('Stale or unknown form reference. Take a fresh snapshot.', toolFailures.staleRef);
    const frame = entry.embedded
      ? await frameScope(context, owner, { tabId, target: entry, preparedScope: scope })
      : scope;
    const name = fieldTools[kind];
    await browser.runInPage(tabId, entry.documentId, {
      kind: 'inspect',
      origin: entry.origin,
      ref,
      action: actionNames[name],
      label: value.label,
      checked: value.checked,
    });
    await frame.check();
    prepared.push({ name, args: { tabId, ref, ...value } });
  }
  return prepared;
}

export async function fillForm(context, owner, { input, signal, dispatchTabTool, checkpoint }) {
  const { tabId } = input;
  const scope = await documentScope(context, owner, tabId);
  const state = context.tabs.get(tabId);
  const prepared = await preflightForm(context, owner, { input, scope, signal });
  const entries = [];
  for (const [index, { name, args }] of prepared.entries()) {
    try {
      signal?.throwIfAborted();
      await scope.check();
      // Each field uses the action path while the form holds the tab’s busy slot.
      const result = await dispatchTabTool(context, owner, { name, input: args, signal });
      const { dispatched, checked, observed, requiresDialog, verified } = result;
      const entry = { field: index + 1, dispatched, observed, ...(checked !== undefined && { checked }) };
      entries.push(entry);
      checkpoint?.(entries.length, entry);
      if (
        requiresDialog ||
        ['queued', 'unknown'].includes(dispatched) ||
        (name === 'browser_check' ? args.checked !== checked : verified !== true)
      ) {
        return { tabId, complete: false, entries, status: 'inspect_before_continuing' };
      }
    } catch (error) {
      return {
        tabId,
        complete: false,
        entries,
        failedField: index + 1,
        ...toolErrorFields(annotateTabFailure(error, state)),
      };
    }
  }
  return { tabId, complete: true, entries };
}

export async function fillFields(context, owner, { input, signal, checkpoint }) {
  const { tabId, fields } = input;
  const main = await documentScope(context, owner, tabId);
  const refs = main.references();
  const entries = [];
  for (const [index, field] of fields.entries()) {
    signal?.throwIfAborted();
    const { requiresDialog, ...outcome } = await fillField(context, owner, { field, main, refs, signal });
    const entry = { field: index + 1, ...outcome };
    entries.push(entry);
    checkpoint?.(entries.length, entry);
    // A dialog or an interrupted write can block the next document lookup too.
    if (requiresDialog) return { tabId, complete: false, requiresDialog: true, entries };
    if (signal?.aborted) return { tabId, complete: false, entries };
  }
  return { tabId, complete: entries.every(({ verified }) => verified), entries };
}

async function fillField(context, owner, { field, main, refs, signal }) {
  const { tabId } = main;
  const state = context.tabs.get(tabId);
  const entry = refs.get(field.ref);
  if (field.ref && !entry)
    return { dispatched: false, error: 'Stale or unknown form reference.', errorDetails: toolFailures.staleRef };
  let dispatched = false;
  // One dialog opening covers both the write and the scope check that follows it.
  const opening = context.dialogs?.opening(tabId);
  try {
    // A dialog from the previous field can also stall the next document lookup.
    assertNoObservedDialog(context.dialogs, tabId);
    await main.check();
    const scope = entry?.embedded
      ? await frameScope(context, owner, { tabId, target: entry, preparedScope: main })
      : main;
    assertNoObservedDialog(context.dialogs, tabId);
    return await boundedFieldWork(context, {
      opening,
      signal,
      run: async () => {
        dispatched = true;
        const result = await context.browser.fillField(tabId, entry?.documentId ?? scope.documentId, {
          ...field,
          origin: scope.origin,
        });
        await scope.check();
        return result;
      },
    });
  } catch (error) {
    const failure = signal?.aborted ? cancelledWrite() : annotateTabFailure(error, state);
    return {
      dispatched: dispatched && error.name !== 'PageOperationError' ? 'unknown' : false,
      ...(failure.requiresDialog && { requiresDialog: true }),
      ...toolErrorFields(failure),
    };
  } finally {
    opening?.close();
  }
}

export function annotateTabFailure(error, state) {
  if (state?.closed) error.failure = toolFailures.tabClosed;
  else if (error.message === 'The page changed. Take a fresh snapshot.') error.failure = toolFailures.navigation;
  else if (error.name === 'PageOperationError' && error.message.endsWith('Take a fresh snapshot.'))
    error.failure = toolFailures.staleRef;
  return error;
}

function interruptedWrite(message) {
  return Object.assign(new Error(message), { failure: toolFailures.timeout, requiresDialog: true });
}

function cancelledWrite() {
  return new Error('Form entry was interrupted. Inspect the field before continuing.');
}

function stalledField() {
  return interruptedWrite('The field did not answer. A dialog may be open; inspect the field before continuing.');
}

function abortRace(signal) {
  let listener;
  const promise = new Promise((_, reject) => {
    listener = () => reject(cancelledWrite());
    signal.addEventListener('abort', listener, { once: true });
  });
  return { promise, close: () => signal.removeEventListener('abort', listener) };
}

function dialogRace(opening) {
  return opening.result.then(() => {
    throw interruptedWrite('A dialog opened during form entry. Check the field before continuing.');
  });
}

async function boundedFieldWork(context, { opening, signal, run }) {
  const { setTimer, clearTimer } = context;
  signal?.throwIfAborted();
  const aborted = signal && abortRace(signal);
  let timer;
  try {
    const work = run();
    const deadline = new Promise((_, reject) => {
      timer = setTimer(() => reject(stalledField()), fillResponseMs);
    });
    return await Promise.race([
      work,
      deadline,
      ...(aborted ? [aborted.promise] : []),
      ...(opening ? [dialogRace(opening)] : []),
    ]);
  } finally {
    clearTimer(timer);
    aborted?.close();
  }
}
