import { staleRefError, toolErrorFields } from '../../protocol/errors.js';
import { act } from './actions.js';
import { clickOutcome, watchActivation } from './click-downloads.js';
import { dispatchNativeKeys, documentLifetime } from './native-tools.js';
import { assertNoObservedDialog, documentScope, frameScope } from './scopes.js';

export async function typeAndEnter(context, owner, request) {
  const { signal } = request;
  const typed = await act(context, owner, request);
  if (typed.dispatched !== true || !typed.verified) return typed;
  try {
    signal?.throwIfAborted();
    const result = await enterOriginalTarget(context, owner, request);
    const { navigated, url, childTabId, download, ...enter } = result;
    return {
      ...typed,
      typed: true,
      enter,
      ...(navigated && { navigated, url }),
      ...(childTabId && { childTabId }),
      ...(download && { download }),
      ...(enter.dispatched !== true && { status: 'inspect_before_continuing' }),
    };
  } catch (error) {
    return {
      ...typed,
      typed: true,
      enter: { dispatched: false, ...toolErrorFields(error) },
      status: 'inspect_before_continuing',
    };
  }
}

async function enterOriginalTarget(context, owner, { input: { tabId, ref }, signal }) {
  const main = await documentScope(context, owner, tabId);
  const entry = main.references().get(ref);
  if (!entry) throw staleRefError();
  const scope =
    entry.frameId === 0 ? main : await frameScope(context, owner, { tabId, target: entry, preparedScope: main });
  const options = { tabId, ref, origin: entry.origin, documentId: entry.documentId };
  const verify = async () => {
    signal?.throwIfAborted();
    await scope.check();
    assertNoObservedDialog(context.dialogs, tabId);
    return context.browser.runInPage(tabId, entry.documentId, { ...options, kind: 'typed-enter-check' });
  };
  const target = await verify();
  const control = {
    tabId,
    action: 'press',
    key: 'Enter',
    origin: entry.site,
    role: target.role,
    destination: target.destination,
  };
  const activation = watchActivation(context, control, signal);
  const lifetime = documentLifetime(main, signal);
  try {
    const result = await enterOnce(context, { ...options, signal: lifetime, verify }, target);
    return await clickOutcome(result, activation);
  } finally {
    activation.stop();
  }
}

function nativeEnter(context, options) {
  return dispatchNativeKeys(context, { ...options, key: 'Enter', prepare: options.verify }).then((result) => ({
    trusted: true,
    ...result,
  }));
}

async function syntheticEnter(context, { tabId, documentId, origin, ref, verify }) {
  await verify();
  try {
    return await context.browser.runInPage(tabId, documentId, { kind: 'typed-enter-page', origin, ref });
  } catch (error) {
    if (error.name === 'PageOperationError') throw error;
    return { dispatched: 'unknown', trusted: false, ...toolErrorFields(error) };
  }
}

async function enterOnce(context, options, target) {
  const { nativeInput, dialogs } = context;
  if (nativeInput?.enterTarget) return nativeInput.enterTarget(options);
  if (target.native && nativeInput?.keyboard) return nativeEnter(context, { ...options, check: options.verify });
  const opening = dialogs?.opening(options.tabId);
  try {
    if (!opening) return await syntheticEnter(context, options);
    return await Promise.race([
      syntheticEnter(context, options),
      opening.result.then(() => ({ dispatched: 'queued', trusted: false, requiresDialog: true })),
    ]);
  } finally {
    opening?.close();
  }
}
