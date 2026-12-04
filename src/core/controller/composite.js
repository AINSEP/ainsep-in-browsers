import { actionNames } from './actions.js';
import { documentScope, frameScope } from './scopes.js';

const encoder = new TextEncoder();

export async function batch(call, owner, steps, signal) {
  const entries = [];
  for (const { name, arguments: args } of steps) {
    try {
      signal?.throwIfAborted();
      const result = await call(owner, name, args, signal);
      const bytes = encoder.encode(JSON.stringify(result)).length;
      entries.push({ name, ...(bytes <= 1100 ? { result } : { omitted: true, tabId: result.tabId }) });
      if (
        (name === 'browser_check' && result.checked !== args.checked) ||
        name === 'browser_navigate' ||
        name === 'browser_history' ||
        result.dispatched === 'queued' ||
        result.dispatched === 'unknown' ||
        result.conditionMet === false ||
        result.requiresDialog
      )
        return { complete: false, entries, status: 'inspect_before_continuing' };
    } catch (error) {
      return { complete: false, entries, failedTool: name, error: error.message };
    }
  }
  return { complete: true, entries };
}

export async function fillForm(context, owner, { tabId, fields }, signal, dispatchTabTool) {
  const { tabs, browser } = context;
  // Each field tool reaches act() through dispatchTabTool; a native or gesture kind would route elsewhere.
  const fieldTools = { text: 'browser_type', select: 'browser_select', check: 'browser_check' };
  const scope = await documentScope(context, owner, tabId);
  const state = tabs.get(tabId);
  const prepared = [];
  for (const { ref, kind, ...value } of fields) {
    signal?.throwIfAborted();
    const entry = state.refs.get(ref);
    if (!entry) throw new Error('Stale or unknown form reference. Take a fresh snapshot.');
    const frame = entry.embedded ? await frameScope(context, owner, tabId, entry, scope) : scope;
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
  const entries = [];
  for (const [index, { name, args }] of prepared.entries()) {
    try {
      signal?.throwIfAborted();
      await scope.check();
      // Each field uses the action path while the form holds the tab’s busy slot.
      const result = await dispatchTabTool(context, owner, name, args, signal);
      const { dispatched, checked, observed, requiresDialog, verified } = result;
      entries.push({ field: index + 1, dispatched, observed, ...(checked !== undefined && { checked }) });
      if (
        requiresDialog ||
        ['queued', 'unknown'].includes(dispatched) ||
        (name === 'browser_check' ? args.checked !== checked : verified !== true)
      ) {
        return { tabId, complete: false, entries, status: 'inspect_before_continuing' };
      }
    } catch (error) {
      return { tabId, complete: false, entries, failedField: index + 1, error: error.message };
    }
  }
  return { tabId, complete: true, entries };
}
