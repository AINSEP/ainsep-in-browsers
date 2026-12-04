import { fitEncoded } from '../core/bounded-text.js';
import { evaluateRequestedPageScript } from '../core/page/evaluate.js';
import { verifyDocument } from '../core/scoped-document.js';

// The companion repeats each result as text and as structured content in one 256 KiB MCP message.
const maxValueBytes = 64 * 1024;
const blockedMessage =
  "The page's content security policy blocks JavaScript from strings, so AINSEP in Firefox cannot run the script.";

function bounded(key, text) {
  const fitted = fitEncoded(text, maxValueBytes);
  return { [key]: fitted.text, ...(fitted.truncated && { truncated: true }) };
}

function describeOutcome({ type, subtype, value, description, exception }) {
  if (exception !== undefined) return bounded('exception', exception);
  if (value !== undefined) return { type, ...bounded('value', value) };
  if (description === undefined) return { type };
  return { type, ...(subtype && { subtype }), ...bounded('description', description) };
}

// Firefox cannot stop a script that is already running, but a cancelled call stops waiting for it.
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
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

export async function runRequestedScript(api, target) {
  const { signal, getFrames } = target;
  const verify = () => verifyDocument(getFrames, target);
  await verify();
  signal?.throwIfAborted();
  const [entry] = await injectScript(api, target);
  signal?.throwIfAborted();
  const changed = await pageChanged(verify);
  signal?.throwIfAborted();
  if (entry?.result?.blocked) throw new Error(blockedMessage);
  if (entry?.result) return { ...describeOutcome(entry.result), ...changed };
  if (changed.navigated) return changed;
  throw new Error('The script did not return a result.');
}

async function injectScript(api, { tabId, documentId, expression, signal }) {
  try {
    const injection = api.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      world: 'MAIN',
      func: evaluateRequestedPageScript,
      args: [expression],
    });
    return await untilAborted(injection, signal);
  } catch {
    // Firefox rejects the injection when its document unloads. The caller checks the document again.
    signal?.throwIfAborted();
    return [];
  }
}
