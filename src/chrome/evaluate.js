import { fitEncoded } from '../core/bounded-text.js';
import { withDebugger } from './debugger-lease.js';
import { verifyDocument } from '../core/scoped-document.js';

// The companion repeats each result as text and as structured content in one 256 KiB MCP message.
const maxValueBytes = 64 * 1024;
// Stop runaway synchronous work, such as an endless loop, so the tab and its debugger lease are released.
// A caller with longer work passes its own timeoutMs.
const defaultEvaluationTimeoutMs = 30_000;
const objectGroup = 'ainsep-evaluate';
// Plain objects and arrays are copied as JSON. Nodes, errors and other objects keep Chrome's description.
const copiedSubtypes = new Set([undefined, 'array']);
// JSON has no form for these, so list their items and keep the description that names the collection.
const listedSubtypes = new Set(['map', 'set', 'typedarray']);

async function verifiedContext(lease, verify) {
  const { frameTree } = await lease.send('Page.getFrameTree');
  const { id: frameId } = frameTree.frame;
  await lease.acquireDomain('Runtime').ready;
  // Capture the context before verifying the document so a later navigation cannot replace the target.
  const id = lease.contexts.mainWorld(frameId);
  await verify();
  if (!id || id !== lease.contexts.mainWorld(frameId))
    throw new Error("Chrome could not identify the shared page's JavaScript context.");
  return id;
}

// The only adapter function that may send requested page JavaScript to Chrome's debugger.
// The Semgrep rule ainsep-cdp-requested-script-scope keeps its definition in this file.
async function evaluateRequestedScript(send, request, state) {
  const { expression, uniqueContextId, timeoutMs = defaultEvaluationTimeoutMs } = request;
  let outcome;
  state.running = true;
  try {
    outcome = await send('Runtime.evaluate', {
      expression,
      uniqueContextId,
      objectGroup,
      // Behave like the DevTools console: return the last expression, allow top-level await and redeclarations.
      replMode: true,
      awaitPromise: true,
      returnByValue: false,
      // Allow APIs that need user activation, as a command the user types into the console can.
      userGesture: true,
      // The DevTools console still works on pages whose content security policy blocks eval.
      allowUnsafeEvalBlockedByCSP: true,
      timeout: timeoutMs,
    });
  } finally {
    state.running = false;
  }
  const { result, exceptionDetails } = outcome;
  if (exceptionDetails) return { exceptionDetails };
  const listed = listedSubtypes.has(result.subtype);
  if (!result.objectId || result.type !== 'object' || !(listed || copiedSubtypes.has(result.subtype)))
    return { result };
  try {
    // Copy the returned object by value without running the requested script a second time.
    const copy = await send('Runtime.callFunctionOn', {
      objectId: result.objectId,
      functionDeclaration: listed ? 'function () { return [...this]; }' : 'function () { return this; }',
      returnByValue: true,
    });
    if (copy.exceptionDetails) return { result };
    return { result: listed ? { ...result, value: copy.result.value } : copy.result };
  } catch {
    // Cyclic or oversized objects cannot be returned by value. Their description still identifies them.
    return { result };
  }
}

// Release the result and exception objects so a long-lived debugger session does not keep them alive.
async function releaseObjects(send) {
  try {
    await send('Runtime.releaseObjectGroup', { objectGroup });
  } catch {
    // The page may have navigated or the debugger may have detached.
  }
}

function bounded(key, text, complete) {
  if (complete) return { [key]: text };
  const fitted = fitEncoded(text, maxValueBytes);
  return { [key]: fitted.text, ...(fitted.truncated && { truncated: true }) };
}

function describeException({ exception, text }) {
  if (exception?.description != null) return exception.description;
  if (exception && Object.hasOwn(exception, 'value')) return String(exception.value);
  return text ?? 'Uncaught';
}

/** @param {Awaited<ReturnType<typeof evaluateRequestedScript>>} outcome */
function describeOutcome({ result, exceptionDetails }, complete) {
  if (exceptionDetails) return bounded('exception', describeException(exceptionDetails), complete);
  const { type, subtype } = result;
  if (type === 'undefined') return { type };
  const value = Object.hasOwn(result, 'value') && bounded('value', JSON.stringify(result.value), complete);
  if (value && !listedSubtypes.has(subtype)) return { type, ...value };
  return {
    type,
    ...(subtype && { subtype }),
    ...bounded('description', result.unserializableValue ?? result.description ?? type, complete),
    ...value,
  };
}

async function pageChanged(verify) {
  try {
    await verify();
    return {};
  } catch {
    // A script may legitimately navigate. Report it instead of discarding the result.
    return { navigated: true };
  }
}

export async function evaluateInPage(api, target) {
  const { tabId, signal, expression, timeoutMs, getFrames } = target;
  const verify = () => verifyDocument(getFrames, target);
  await verify();
  const state = { running: false, evaluating: false };
  const cleanup = async ({ send, shared }) => {
    try {
      // Chrome terminates the renderer's current script, so only send this while our evaluation is pending.
      if (state.running) await send('Runtime.terminateExecution');
    } finally {
      if (shared && state.evaluating) await releaseObjects(send);
    }
  };
  try {
    return await withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, async (lease) => {
      const uniqueContextId = await verifiedContext(lease, verify);
      const { send } = lease;
      state.evaluating = true;
      try {
        const outcome = describeOutcome(
          await evaluateRequestedScript(send, { expression, uniqueContextId, timeoutMs }, state),
          target.complete,
        );
        return { ...outcome, ...(await pageChanged(verify)) };
      } finally {
        if (!signal?.aborted) {
          state.evaluating = false;
          await releaseObjects(send);
        }
      }
    });
  } finally {
    // Chrome can report a termination error when the caller needs the cancellation reason.
    signal?.throwIfAborted();
  }
}
