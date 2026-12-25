import { BrowserToolError, toolFailures } from '../../protocol/errors.js';

const notices = new WeakMap();
const leaseTools = {
  routes: ['browser_network'],
  log: ['browser_network', 'browser_console'],
  emulation: ['browser_emulate'],
  webauthn: ['browser_webauthn'],
  trace: ['browser_diagnostics'],
  recording: ['browser_record'],
  pointerHold: ['browser_mouse'],
};

export function reportRouteInterruption({ features, signal }, kinds) {
  if (signal.aborted) return;
  const pending = notices.get(features) ?? new Map();
  notices.set(features, pending);
  const message =
    kinds.length === 1 && kinds[0] === 'routes'
      ? 'Chrome stopped request interception after a paused request could not be continued. Reinstall the rules to resume routing.'
      : 'Chrome reset its shared debugger to release a paused request or script. Restart any affected developer features you still need.';
  for (const kind of kinds) {
    for (const name of leaseTools[kind] ?? []) pending.set(name, message);
  }
  if (kinds.includes('trace')) void features.disposer('performance-trace')?.();
}

function takeNotice(features, name) {
  const pending = notices.get(features);
  const message = pending?.get(name);
  if (message) pending.delete(name);
  return message;
}

export async function withDeveloperInterruption(state, name, run) {
  const features = state?.developer.features;
  try {
    const result = await run();
    const message = takeNotice(features, name);
    return message ? { ...result, developerInterruption: message } : result;
  } catch (error) {
    const message = takeNotice(features, name);
    if (!message) throw error;
    throw new BrowserToolError(`${message} ${error.message}`, error.failure ?? toolFailures.developerSessionEnded);
  }
}
