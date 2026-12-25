import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { grantScope } from './scopes.js';

const feature = 'virtual-authenticators';

function missing({ action, authenticatorId }) {
  if (action === 'list') return { authenticators: [] };
  if (action === 'remove') return { authenticatorId, removed: false };
  if (action === 'clear') return { removed: 0 };
  throw new Error('That virtual device is no longer available in this tab share.');
}

async function exercise(devices, input) {
  const { action, authenticatorId, options } = input;
  if (!devices) return missing(input);
  if (action === 'list') return { authenticators: await devices.list() };
  if (action === 'create') return devices.create(options);
  if (action === 'configure') return devices.configure(authenticatorId, options);
  if (action === 'remove') return { authenticatorId, removed: await devices.remove(authenticatorId) };
  return { removed: await devices.clear() };
}

export async function manageAuthenticators(context, owner, { input, signal }) {
  const { tabId, action } = input;
  const { authenticators } = context;
  if (!authenticators)
    throw new BrowserToolError(
      'Virtual authenticators are unavailable in this browser.',
      toolFailures.unsupportedCapability,
    );
  const scope = await grantScope(context, owner, tabId);
  const owned = await scope.features.get(feature);
  const current = owned === authenticators.current(tabId) ? owned : undefined;
  const devices =
    current ??
    (action === 'create' &&
      (await scope.features.start(feature, {
        signal,
        reuse: () => Boolean(authenticators.current(tabId)),
        create: (active) => authenticators.open({ tabId, signal: active, newId: context.newId }),
      })));
  try {
    await scope.check();
    return { tabId, ...(await exercise(devices, input)) };
  } finally {
    if (devices && devices.empty()) await scope.features.disposer(feature)?.();
  }
}
