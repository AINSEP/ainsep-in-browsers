import { BrowserToolError, toolFailures } from '../../protocol/errors.js';
import { reportRouteInterruption } from './developer-interruptions.js';
import { documentScope, grantScope } from './scopes.js';

async function openPoints(context, owner, { scope, signal, startActivityLog }) {
  const document = await documentScope(context, owner, scope.tabId);
  const { devtools } = context;
  await startActivityLog(context, { scope: document, devtools, signal });
  return scope.features.start('logpoints', {
    signal,
    reuse: () => Boolean(devtools.logpoints(scope.tabId)),
    create: (active) =>
      devtools.openLogpoints({
        ...scope,
        signal: active,
        newId: context.newId,
        report: (kinds) => reportRouteInterruption(scope, kinds),
      }),
  });
}

function reply(points, { action, logpointId }) {
  if (action === 'logpoints') return { logpoints: points?.list() ?? [] };
  if (action === 'removeLogpoint') return { logpointId, removed: false };
  return { removed: 0 };
}

async function modify(points, input) {
  if (!points || input.action === 'logpoints') return reply(points, input);
  if (input.action === 'clearLogpoints') return { removed: await points.clear() };
  const { logpointId } = input;
  return { logpointId, removed: await points.remove(logpointId) };
}

export async function manageLogpoints(context, owner, { input, signal, startActivityLog }) {
  const { tabId, action, logpoint } = input;
  const { devtools } = context;
  if (!devtools?.openLogpoints)
    throw new BrowserToolError('Logpoints are unavailable in this browser.', toolFailures.unsupportedCapability);
  const scope = await grantScope(context, owner, tabId);
  const owned = await scope.features.get('logpoints');
  if (action === 'setLogpoint') {
    const points = await openPoints(context, owner, { scope, signal, startActivityLog });
    try {
      return { tabId, ...(await points.set(logpoint)) };
    } catch (error) {
      if (points.list().length === 0) await scope.features.disposer('logpoints')?.();
      throw error;
    }
  }
  const points = owned === devtools.logpoints(tabId) ? owned : undefined;
  const result = await modify(points, input);
  if (points && points.list().length === 0) await scope.features.disposer('logpoints')?.();
  return { tabId, ...result };
}
