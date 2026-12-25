import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { grantScope } from './scopes.js';
import { clearPicture } from './sessions.js';

const geometry = new Set(['viewport', 'touch', 'media']);

function invalidateGeometry(context, tabId) {
  const state = context.tabs.get(tabId);
  if (!state) return;
  clearPicture(context, state);
  state.refs = new Map();
  state.treeRead = undefined;
}

function receipt(tabId, handle) {
  return { tabId, ...(handle?.status() ?? { active: false, applied: [], reloadRecommended: false }) };
}

async function applySections(context, handle, { scope, signal, changes }) {
  const { tabId } = scope;
  const invalidate = Object.keys(changes).some((section) => geometry.has(section));
  try {
    const active = signal ? AbortSignal.any([scope.signal, signal]) : scope.signal;
    const result = await handle.set(changes, active);
    if (!result.active) await scope.features.disposer('emulation')?.();
    return { tabId, ...result };
  } finally {
    if (invalidate && !scope.signal.aborted) invalidateGeometry(context, tabId);
  }
}

export async function emulate(context, owner, { input, signal }) {
  const { tabId, action, reset, ...settings } = input;
  const { emulation } = context;
  if (!emulation)
    throw new BrowserToolError('Emulation is unavailable in this browser.', toolFailures.unsupportedCapability);
  const scope = await grantScope(context, owner, tabId);
  const owned = await scope.features.get('emulation');
  const enabled = owned === emulation.current(tabId) ? owned : undefined;
  if (action === 'status' || (action === 'reset' && !enabled)) return receipt(tabId, enabled);
  const handle =
    enabled ??
    (await scope.features.start('emulation', {
      signal,
      reuse: () => Boolean(emulation.current(tabId)),
      create: (active) => emulation.open({ tabId, signal: active }),
    }));
  await scope.check();
  const changes =
    action === 'set'
      ? settings
      : Object.fromEntries((reset ?? handle.status().applied).map((section) => [section, undefined]));
  return applySections(context, handle, { scope, signal, changes });
}
