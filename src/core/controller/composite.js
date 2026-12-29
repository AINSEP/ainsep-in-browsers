import { waitingForPerson } from './approvals.js';
import { BrowserToolError, toolErrorFields, toolFailures } from '../../protocol/errors.js';
import { maxMessageBytes } from '../../protocol/tools.js';
import { maxBatchReceiptBytes, maxCompoundReceiptBytes, minCompoundReceiptBytes } from '../../protocol/limits.js';
import { encodedSize } from '../bounded-text.js';
import { artifactBytes } from '../file-export.js';
import { imageFileExtension, presentGenerated, storeGenerated } from './generated-files.js';
import { actionNames } from './actions.js';
import { documentScope, frameScope } from './scopes.js';
import { beforeNavigation } from './page-load.js';

// A modal dialog blocks the renderer until it closes, so bound a field write and its scope check together.
// A busy page can take a long time to answer, and a dialog that opens ends the wait at once.
// MCP clients commonly give up on a call after 60 seconds, so answer before that.
const fillResponseMs = 45_000;
// The steps after one of these work with the page that it loads.
const navigationTools = new Set(['browser_navigate', 'browser_history']);

/** @param {{run: Function, steps: {name: string, arguments: object}[], signal?: AbortSignal, checkpoint?: Function, continueOnError?: boolean}} options */
export async function batch(context, owner, options) {
  const { run, steps, signal, checkpoint, continueOnError } = options;
  const entries = [];
  let room = maxBatchReceiptBytes;
  const receipt = (name, result) => {
    const maxBytes = Math.max(minCompoundReceiptBytes, Math.min(room, maxCompoundReceiptBytes));
    return batchReceipt(context, owner, { name, result, maxBytes });
  };
  const arrival = (name, tabId) => navigationTools.has(name) && beforeNavigation(context, tabId, signal);
  let complete = true;
  let lastImage;
  for (const step of steps) {
    if (signal?.aborted) {
      return batchImage({ complete: false, entries, failedTool: step.name, error: signal.reason.message }, lastImage);
    }
    const outcome = await runStep(run, step, { signal, receipt, arrival });
    room -= encodedSize(outcome.entry);
    lastImage = outcome.image ?? lastImage;
    // A fail-fast reply keeps the failure at the top level and preserves earlier receipts.
    if (!continueOnError && Object.hasOwn(outcome.entry, 'error'))
      return batchImage({ complete: false, entries, ...outcome.failure }, lastImage);
    entries.push(outcome.entry);
    checkpoint?.(entries.length, batchCheckpoint(outcome.entry));
    if (!outcome.failure) continue;
    complete = false;
    if (!continueOnError) return batchImage({ complete, entries, ...outcome.failure }, lastImage);
  }
  return batchImage({ complete, entries }, lastImage);
}

async function runStep(run, { name, arguments: args }, { signal, receipt, arrival }) {
  try {
    const arrive = await arrival(name, args.tabId);
    const result = await run(name, args, signal);
    if (arrive && result.dispatched === true) await arrive();
    const entry = receipt(name, result);
    const failure = stopsBatch(name, args, result) ? { status: 'inspect_before_continuing' } : undefined;
    return { entry, failure, image: name === 'browser_screenshot' ? result.image : undefined };
  } catch (error) {
    const failure = toolErrorFields(error);
    return { entry: { name, ...failure }, failure: { failedTool: name, ...failure } };
  }
}

function batchImage(result, image) {
  // Allow room for the native and MCP envelope and for both copies of the structured receipts.
  const fits =
    image && encodedSize(result) + encodedSize(JSON.stringify(result)) + encodedSize(image) + 512 <= maxMessageBytes;
  return fits ? { ...result, image } : result;
}

function screenshotEntry(context, owner, { result, maxBytes }) {
  const { image, file, ...details } = result;
  const { data, mimeType } = image;
  const { tabId, screenshotId, width, height, regionsMasked, viewport, region } = details;
  const receipt =
    file ??
    storeGenerated(context, owner, {
      filename: `screenshot-${context.now()}.${imageFileExtension(mimeType)}`,
      mimeType,
      chunks: [artifactBytes({ data })],
      tabId,
    });
  const summary = { tabId, screenshotId, width, height, regionsMasked, viewport, region, artifactId: receipt.fileId };
  const shown = { ...details, artifactId: receipt.fileId, file: receipt };
  const name = 'browser_screenshot';
  return {
    name,
    result: presentGenerated(context, owner, {
      result: shown,
      filename: `screenshot-receipt-${context.now()}`,
      maxBytes,
      summary,
    }),
  };
}

function batchReceipt(context, owner, { name, result, maxBytes }) {
  if (name === 'browser_screenshot' && result.image) return screenshotEntry(context, owner, { result, maxBytes });
  // Keep an action's existing compact receipt when its change report is the only part that does not fit.
  if (result.changes && encodedSize(result) > maxBytes) {
    const shortened = { ...result, changes: 'Too long for a batch. Take a snapshot to see the page.' };
    if (encodedSize(shortened) <= maxBytes) return { name, result: shortened };
  }
  const { tabId, fileId, complete, dispatched, failedField } = result;
  const presented = presentGenerated(context, owner, {
    result,
    filename: name + '-' + context.now(),
    maxBytes,
    summary: { tabId, fileId, complete, dispatched, failedField },
  });
  const entry = { name, result: presented };
  return presented === result ? entry : { ...entry, omitted: true, ...(tabId !== undefined && { tabId }) };
}

function batchCheckpoint(entry) {
  // The bridge accepts a bounded result or the legacy omission marker as two distinct checkpoint shapes.
  return entry.omitted ? { name: entry.name, result: entry.result } : entry;
}

function stopsBatch(name, args, result) {
  return (
    (name === 'browser_check' && result.checked !== args.checked) ||
    result.dispatched === 'queued' ||
    result.dispatched === 'unknown' ||
    result.conditionMet === false ||
    result.status === 'inspect_before_continuing' ||
    result.complete === false ||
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
      labels: value.labels,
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
    const { interruption, ...outcome } = await fillField(context, owner, { field, main, refs, signal });
    const entry = { field: index + 1, ...outcome };
    entries.push(entry);
    checkpoint?.(entries.length, entry);
    // A dialog or an unanswered write can block the next field too.
    if (interruption) return { tabId, complete: false, ...interruption, entries };
  }
  return { tabId, complete: entries.every(({ verified }) => verified), entries };
}

async function fillField(context, owner, { field, main, refs, signal }) {
  const { tabId } = main;
  const entry = refs.get(field.ref);
  if (field.ref && !entry)
    return { dispatched: false, error: 'Stale or unknown form reference.', errorDetails: toolFailures.staleRef };
  const progress = { dispatched: false };
  const attempt = new AbortController();
  // A modal can block either scope validation or the write itself.
  const opening = context.dialogs?.opening(tabId);
  try {
    const write = async () => {
      const scope = await fieldScope(context, owner, { main, entry });
      attempt.signal.throwIfAborted();
      signal?.throwIfAborted();
      const documentId = entry?.documentId ?? scope.documentId;
      return writeField(context, { tabId, documentId, scope, field, progress });
    };
    const waiting = () => waitingForPerson(context, tabId);
    return await answeredWrite(context, { write, opening, signal, waiting });
  } catch (error) {
    return fieldFailure(error, { state: context.tabs.get(tabId), signal, dispatched: progress.dispatched });
  } finally {
    // A scope check that finishes later must not dispatch the abandoned field.
    attempt.abort();
    opening?.close();
  }
}

async function fieldScope(context, owner, { main, entry }) {
  const { tabId } = main;
  // A dialog from the previous field can also stall the next document lookup.
  checkFormDialog(context.dialogs, tabId);
  await main.check();
  const scope = entry?.embedded
    ? await frameScope(context, owner, { tabId, target: entry, preparedScope: main })
    : main;
  checkFormDialog(context.dialogs, tabId);
  return scope;
}

async function writeField({ browser }, { tabId, documentId, scope, field, progress }) {
  progress.dispatched = true;
  const result = await browser.fillField(tabId, documentId, { ...field, origin: scope.origin });
  await scope.check();
  return result;
}

function fieldFailure(error, { state, signal, dispatched }) {
  const failure = signal?.aborted
    ? interruptedWrite('Form entry was interrupted. Inspect the field before continuing.', {})
    : annotateTabFailure(error, state);
  return {
    interruption: failure.interruption,
    dispatched: dispatched && error.name !== 'PageOperationError' ? 'unknown' : false,
    ...toolErrorFields(failure),
  };
}

export function annotateTabFailure(error, state) {
  if (state?.closed) error.failure = toolFailures.tabClosed;
  else if (error.name === 'PageOperationError' && error.message.endsWith('Take a fresh snapshot.'))
    error.failure = toolFailures.staleRef;
  return error;
}

// The interruption fields go into the reply for the whole form, which also stops a fail-fast batch.
function interruptedWrite(message, interruption) {
  return Object.assign(new Error(message), { interruption });
}

function stalledWrite() {
  const message = 'The field did not answer. A dialog may be open; inspect the field before continuing.';
  return Object.assign(interruptedWrite(message, { dispatched: 'unknown' }), { failure: toolFailures.timeout });
}

function formDialogError() {
  const message = 'A dialog opened during form entry. Check the field before continuing.';
  return interruptedWrite(message, { requiresDialog: true });
}

function checkFormDialog(dialogs, tabId) {
  if (dialogs?.observed(tabId)) throw formDialogError();
}

function dialogInterruption(opening) {
  return opening.result.then(() => {
    throw formDialogError();
  });
}

/** Returns the write's result, or fails once a dialog, a cancelled call or a silent page interrupts it. */
async function answeredWrite({ setTimer, clearTimer }, { write, opening, signal, waiting }) {
  const { promise: interrupted, reject } = Promise.withResolvers();
  const cancel = () => reject(signal.reason);
  // A field that waits on an approval card has not stalled.
  const expire = () => {
    if (waiting()) timer = setTimer(expire, fillResponseMs);
    else reject(stalledWrite());
  };
  let timer = setTimer(expire, fillResponseMs);
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([write(), interrupted, ...(opening ? [dialogInterruption(opening)] : [])]);
  } finally {
    clearTimer(timer);
    signal?.removeEventListener('abort', cancel);
  }
}
