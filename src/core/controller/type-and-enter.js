import { toolErrorFields } from '../../protocol/errors.js';
import { act } from './actions.js';
import { clickOutcome, watchActivation } from './click-downloads.js';
import { dispatchNativeKeys, documentLifetime } from './native-tools.js';
import { assertNoObservedDialog, referenceScope } from './scopes.js';

export async function typeAndEnter(context, owner, request) {
  const { signal, input } = request;
  const target = await referenceScope(context, owner, input);
  const enterToken = context.newId();
  const calls = { ...request, input: { ...input, enterToken } };
  try {
    const typed = await act(context, owner, calls);
    if (typed.dispatched !== true || !typed.verified) {
      const error = 'The text was not verified. Enter was not sent.';
      return { ...typed, typed: false, enter: { dispatched: false, error }, status: 'inspect_before_continuing' };
    }
    return await finishEnter(context, target, { typed, signal, input: calls.input });
  } finally {
    clearTypedValue(context, target, enterToken);
  }
}

async function finishEnter(context, target, { typed, signal, input }) {
  try {
    signal?.throwIfAborted();
    const result = await enterOriginalTarget(context, target, { input, signal });
    const { navigated, url, childTabId, openerTabId, download, ...enter } = result;
    return {
      ...typed,
      typed: true,
      enter,
      ...(navigated && { navigated, url }),
      ...(childTabId && { childTabId, openerTabId }),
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

function clearTypedValue({ browser }, { scope, entry }, enterToken) {
  const { tabId, origin } = scope;
  // The renderer may still be blocked by a dialog. A queued cleanup can only remove this call’s proof.
  void browser
    .runInPage(tabId, entry.documentId, { kind: 'typed-enter-clear', origin, enterToken })
    .catch(() => undefined);
}

async function enterOriginalTarget(context, { main, entry, scope }, { input: { tabId, ref, enterToken }, signal }) {
  const options = { tabId, ref, origin: entry.origin, documentId: entry.documentId, enterToken };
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

async function syntheticEnter(context, { tabId, documentId, origin, ref, enterToken, verify }) {
  await verify();
  try {
    return await context.browser.runInPage(tabId, documentId, { kind: 'typed-enter-page', origin, ref, enterToken });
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
