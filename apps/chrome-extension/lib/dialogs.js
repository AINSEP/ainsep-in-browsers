import { acquireDebugger } from './debugger-lease.js';
import { webUrl } from './browser.js';

const lifetimeMs = 90_000;
const sensitive = /password|passcode|token|secret|api.key|credit.card|verification.code/i;

function display(text) {
  return String(text ?? '').replace(/\s+/g, ' ').slice(0, 280)
    .replace(/\b(?:\d[ -]?){13,19}\b/g, '[masked]')
    .replace(/\b(?:sk-[a-z0-9_-]{12,}|Bearer\s+[a-z0-9_.-]{12,})\b/gi, '[masked]');
}

export function createDialogTracker(api, { onChange }) {
  const active = new Map();

  function stop(tabId) {
    const watch = active.get(tabId);
    if (!watch) return;
    active.delete(tabId);
    clearTimeout(watch.timer);
    onChange();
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
    return { result, close: () => watch.listeners.delete(listener) };
  }

  api.debugger.onEvent.addListener((source, event, params) => {
    const watch = active.get(source.tabId);
    if (!watch || source.sessionId) return;
    if (event === 'Page.javascriptDialogOpening') {
      const type = String(params?.type ?? '');
      const message = display(params?.message);
      const allowed = webUrl(params?.url)?.origin === watch.origin
        && ['alert', 'confirm', 'prompt', 'beforeunload'].includes(type);
      watch.dialog = {
        id: crypto.randomUUID(),
        type: allowed ? type : 'unshared',
        message: allowed && !sensitive.test(message) ? message : 'Handle this dialog directly in Chrome.',
        manual: !allowed || (type === 'prompt' && sensitive.test(message)),
      };
      for (const listener of watch.listeners) listener(watch.dialog);
      watch.listeners.clear();
      onChange();
    }
    if (event === 'Page.javascriptDialogClosed') {
      watch.dialog = undefined;
      onChange();
    }
  });

  api.debugger.onDetach.addListener(({ tabId }) => { void stop(tabId)?.catch(() => {}); });

  async function watch({ tabId, origin, check, signal }) {
    if (active.has(tabId)) return { watching: true };
    await check();
    const state = { origin, listeners: new Set() };
    active.set(tabId, state);
    try {
      const lease = await acquireDebugger(api, { tabId, signal });
      state.lease = lease;
      if (active.get(tabId) !== state || signal?.aborted) {
        await lease.close();
        throw new Error('The dialog watch was cancelled.');
      }
      await check();
      await lease.send('Page.enable');
      if (active.get(tabId) !== state) throw new Error('The dialog watch was cancelled.');
      state.timer = setTimeout(() => { void stop(tabId)?.catch(() => {}); }, lifetimeMs);
      onChange();
      return { watching: true, expiresInMs: lifetimeMs };
    } catch (error) {
      if (active.get(tabId) === state) await stop(tabId);
      throw error;
    }
  }

  async function respond(tabId, id, accept, input) {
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

  return {
    watch, stop, observed, opening, respond,
    status: (tabId) => ({ watching: active.has(tabId), dialog: observed(tabId) ?? null, untrustedPageContent: true }),
  };
}
