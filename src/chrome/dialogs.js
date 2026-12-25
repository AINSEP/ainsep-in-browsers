import { acquireDebugger, bindDebuggerDetach } from './debugger-lease.js';
import { userWasActive } from '../core/page/user-activation.js';
import { webUrl } from '../core/urls.js';

const lifetimeMs = 90_000;
// A frozen page never answers, and leaving it must still work.
const leavingCheckMs = 1000;
const sensitive = /password|passcode|token|secret|api.key|credit.card|verification.code/i;

function display(text) {
  return String(text ?? '').replace(/\s+/g, ' ').slice(0, 280)
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[masked]')
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/gi, '[masked]');
}

/**
 * @typedef {object} DialogTrackerOptions
 * @property {() => void} [onChange]
 * @property {typeof setTimeout} [setTimeout]
 * @property {typeof clearTimeout} [clearTimeout]
 * @property {() => string} [newId]
 */

export function createDialogTracker(api, /** @type {DialogTrackerOptions} */ { onChange, setTimeout: setTimer = setTimeout, clearTimeout: clearTimer = clearTimeout, newId = () => crypto.randomUUID() } = {}) {
  const active = new Map();
  const closing = new Map();

  function forget(tabId, watch) {
    if (active.get(tabId) !== watch) return;
    active.delete(tabId);
    rememberClosing(closing, tabId, watch.lease);
    clearTimer(watch.timer);
    watch.unlinkPage?.();
    watch.listeners.clear();
    watch.end();
    onChange();
  }

  function stop(tabId, watch = active.get(tabId)) {
    if (!watch) return closing.get(tabId);
    if (active.get(tabId) !== watch) return watch.lease?.close();
    forget(tabId, watch);
    // Before the lease exists, this cancels its attach. Afterwards the lease is already closing and
    // releases the Page domain within its own time limit, even if the page never answers.
    watch.abort.abort(new Error('The dialog watch was cancelled.'));
    return watch.lease?.close();
  }

  function observed(tabId) {
    const watch = active.get(tabId);
    return watch?.dialog;
  }

  function opening(tabId) {
    const watch = active.get(tabId);
    if (!watch) return;
    let listener;
    const result = new Promise((resolve) => { listener = resolve; });
    watch.listeners.add(listener);
    return { result, ended: watch.ended, close: () => watch.listeners.delete(listener) };
  }

  bindDebuggerDetach(api);

  const watch = (scope) => watchDialog(api, { active, onChange, forget, stop, setTimer, newId }, scope);

  return {
    watch,
    watchLeaving: (scope) => watchLeaving(api, { watch, setTimer, clearTimer }, scope),
    stop, observed, opening,
    respond: (tabId, id, /** @type {{accept?: boolean, input?: string}} */ { accept, input } = {}) =>
      respond({ active, onChange }, { tabId, id, accept, input }),
    status: (tabId) => ({ watching: active.has(tabId), dialog: observed(tabId) ?? null, untrustedPageContent: true }),
  };
}

// A watch leaves the event router immediately. Keep its debugger teardown reachable so the
// grant registry can wait before opening the replacement watch.
function rememberClosing(closing, tabId, lease) {
  if (!lease) return;
  const pending = lease.close();
  closing.set(tabId, pending);
  void pending.then(() => {
    if (closing.get(tabId) === pending) closing.delete(tabId);
  });
}

function listenForDialogs(watch, { onChange, newId }) {
  watch.lease.listen((event, params) => {
    if (event === 'Page.javascriptDialogOpening') {
      watch.dialog = observedDialog(params, watch.origin, newId);
      for (const listener of watch.listeners) listener(watch.dialog);
      watch.listeners.clear();
      onChange();
    }
    if (event === 'Page.javascriptDialogClosed') {
      watch.dialog = undefined;
      onChange();
    }
  });
}

function observedDialog(params, origin, newId) {
  const type = String(params?.type ?? '');
  const message = display(params?.message);
  const allowed = webUrl(params?.url)?.origin === origin
    && ['alert', 'confirm', 'prompt', 'beforeunload'].includes(type);
  return dialogDetails(newId(), { type, message, allowed });
}

function dialogDetails(id, { type, message, allowed }) {
  return {
    id,
    type: allowed ? type : 'unshared',
    message: allowed && !sensitive.test(message) ? message : 'Handle this dialog directly in Chrome.',
    manual: !allowed || (type === 'prompt' && sensitive.test(message)),
  };
}

async function respond({ active, onChange }, { tabId, id, accept, input }) {
  const watch = active.get(tabId);
  const dialog = watch?.dialog;
  if (dialog?.id !== id || !watch.lease) throw new Error('The observed dialog changed.');
  if (dialog.manual) throw new Error('Handle this dialog directly in Chrome.');
  if (input !== undefined && dialog.type !== 'prompt') throw new Error('Text only applies to a JavaScript prompt.');
  await watch.lease.send('Page.handleJavaScriptDialog', {
    accept, ...(input === undefined ? {} : { promptText: input }),
  });
  if (watch.dialog === dialog) watch.dialog = undefined;
  onChange();
  return { dispatched: true, type: dialog.type, accepted: accept };
}

// Chrome shows a leave prompt only on a page that the user or native input has touched. The debugger can answer the prompt
// only if it was attached before the prompt opened.
async function watchLeaving(api, { watch, setTimer, clearTimer }, scope) {
  const abort = new AbortController();
  const { promise: expired, reject } = Promise.withResolvers();
  const timer = setTimer(() => {
    const failure = new Error('The page did not answer before it was left.');
    abort.abort(failure);
    reject(failure);
  }, leavingCheckMs);
  const signal = AbortSignal.any([scope.pageSignal, abort.signal]);
  const start = async () => {
    if (await wasUsed(api, scope)) await watch({ ...scope, signal });
  };
  try {
    await Promise.race([start(), expired]);
  } finally {
    clearTimer(timer);
  }
}

async function wasUsed(api, { tabId, documentId }) {
  const [entry] = await api.scripting.executeScript({
    target: { tabId, documentIds: [documentId] },
    func: userWasActive,
  });
  return entry.result;
}

async function watchDialog(api, tracker, { tabId, origin, check, signal, pageSignal }) {
  const { active, onChange, forget, stop, setTimer } = tracker;
  if (active.has(tabId)) return { watching: true };
  await check();
  signal?.throwIfAborted();
  pageSignal?.throwIfAborted();
  if (active.has(tabId)) return { watching: true };
  const abort = new AbortController();
  const onAbort = () => abort.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const { promise: ended, resolve: end } = Promise.withResolvers();
  const state = { origin, abort, ended, end, listeners: new Set() };
  active.set(tabId, state);
  linkWatchToPage(state, pageSignal, () => stop(tabId, state));
  try {
    const lease = await acquireDebugger(api, {
      tabId, kind: 'watch', signal: abort.signal,
      onClose: () => forget(tabId, state),
    });
    await startWatch(state, { lease, check, tracker });
    expireWatch(state, { setTimer, stop: () => stop(tabId, state) });
    onChange();
    return { watching: true, expiresInMs: lifetimeMs };
  } catch (error) {
    await stop(tabId, state);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

// The tab grant outlives the initiating RPC and ends when its document is released.
function linkWatchToPage(state, signal, stop) {
  if (!signal) return;
  const end = () => { void stop(); };
  signal.addEventListener('abort', end, { once: true });
  state.unlinkPage = () => signal.removeEventListener('abort', end);
}

async function startWatch(state, { lease, check, tracker }) {
  state.lease = lease;
  await check();
  lease.check();
  listenForDialogs(state, tracker);
  await Promise.race([lease.acquireDomain('Page').ready, state.ended]);
  lease.check();
}

// Nothing can answer an open dialog once its watch ends, so the watch outlasts the dialog.
function expireWatch(state, { setTimer, stop }) {
  state.timer = setTimer(() => {
    if (state.dialog) expireWatch(state, { setTimer, stop });
    else void stop();
  }, lifetimeMs);
}
