import { fitEncoded } from '../core/bounded-text.js';
import { withDebugger } from './debugger-lease.js';
import { verifyDocument } from '../core/scoped-document.js';

// The companion repeats each result as text and as structured content in one 256 KiB MCP message.
const maxValueBytes = 64 * 1024;
// Stop runaway synchronous work, such as an endless loop, so the tab and its debugger lease are released.
const evaluationTimeoutMs = 30_000;
const objectGroup = 'ainsep-evaluate';
// Plain objects and arrays are copied as JSON. Nodes, maps, errors and other objects keep Chrome's description.
const copiedSubtypes = new Set([undefined, 'array']);

// The only adapter function that may send requested page JavaScript to Chrome's debugger.
// The Semgrep rule ainsep-cdp-requested-script-scope keeps its definition in this file.
async function evaluateRequestedScript(send, expression) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression,
    objectGroup,
    // Behave like the DevTools console: return the last expression, allow top-level await and redeclarations.
    replMode: true,
    awaitPromise: true,
    returnByValue: false,
    // Allow APIs that need user activation, as a command the user types into the console can.
    userGesture: true,
    // The DevTools console still works on pages whose content security policy blocks eval.
    allowUnsafeEvalBlockedByCSP: true,
    timeout: evaluationTimeoutMs,
  });
  if (exceptionDetails) return { exceptionDetails };
  if (!result.objectId || result.type !== 'object' || !copiedSubtypes.has(result.subtype)) return { result };
  try {
    // Copy the returned object by value without running the requested script a second time.
    const copy = await send('Runtime.callFunctionOn', {
      objectId: result.objectId,
      functionDeclaration: 'function () { return this; }',
      returnByValue: true,
    });
    return { result: copy.exceptionDetails ? result : copy.result };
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

function bounded(key, text) {
  const fitted = fitEncoded(text, maxValueBytes);
  return { [key]: fitted.text, ...(fitted.truncated && { truncated: true }) };
}

function describeOutcome({ result, exceptionDetails }) {
  if (exceptionDetails) {
    return bounded('exception', exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'Uncaught');
  }
  const { type, subtype } = result;
  if (type === 'undefined') return { type };
  if (Object.hasOwn(result, 'value')) return { type, ...bounded('value', JSON.stringify(result.value)) };
  return {
    type,
    ...(subtype && { subtype }),
    ...bounded('description', result.unserializableValue ?? result.description ?? type),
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
  const { tabId, signal, expression, getFrames } = target;
  const verify = () => verifyDocument(getFrames, target);
  await verify();
  // Stop a script that is still running when the call is cancelled. Never terminate after a finished run,
  // because Chrome would then terminate the page's next script.
  const cleanup = ({ send }) => (signal?.aborted ? send('Runtime.terminateExecution') : undefined);
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, async ({ send }) => {
    await verify();
    try {
      const outcome = describeOutcome(await evaluateRequestedScript(send, expression));
      // A cancelled call reports the cancellation, not a terminated script or a changed page.
      signal?.throwIfAborted();
      return { ...outcome, ...(await pageChanged(verify)) };
    } finally {
      await releaseObjects(send);
    }
  });
}
