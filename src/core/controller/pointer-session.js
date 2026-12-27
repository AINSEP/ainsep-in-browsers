import { clickOutcome, watchActivation } from './click-downloads.js';
import { pointerDialogOpening } from './native-tools.js';
import { record } from './sessions.js';
import { pointerHoldDisposer, pointerHoldFeature as slot } from './tab-features.js';

const noPress = 'No mouse button is held in this tab.';
const heldActions = new Set(['press', 'move', 'release']);
// DOM buttons masks for the primary, secondary and auxiliary buttons.
const masks = { left: 1, right: 2, middle: 4 };
const gestures = { left: 'click', middle: 'middle', right: 'right' };

function describe({ tabId, action, button, point, modifiers }, receipt) {
  const held = action !== 'release' && receipt.dispatched !== 'unknown';
  return { tabId, action, button, buttons: held ? masks[button] : 0, point, modifiers, held, ...receipt };
}

function checkedPoint(scope, request, point) {
  return async () => {
    request.signal.throwIfAborted();
    await scope.check();
    await request.resolve(point);
    request.signal.throwIfAborted();
  };
}

async function press(context, scope, request) {
  const { input, signal, cancelSignal, onPointerHold } = request;
  const { tabId, point, button = 'left', modifiers = [] } = input;
  const { features, documentSignal } = scope;
  if (features.disposer(slot))
    throw new Error('Release the held mouse button with browser_mouse action release before pressing another.');
  let dispatched = false;
  const position = { point, button, modifiers };
  const info = { ...position, tabId, action: input.action };
  try {
    const held = await features.start(slot, {
      signal,
      lifetime: documentSignal,
      async create(lifetime) {
        const handle = await context.nativeInput.beginPointer({
          ...position,
          tabId,
          documentId: scope.documentId,
          signal,
          lifetime,
          cancelSignal,
          pressId: context.newId(),
          check: checkedPoint(scope, request, point),
          dialogOpening: pointerDialogOpening(context.dialogs, tabId),
          onDispatch: () => {
            dispatched = true;
          },
          onClose: () => {
            void features.disposer(slot)?.();
          },
        });
        return { value: { handle, position }, dispose: handle.close };
      },
    });
    const stop = features.disposer(slot);
    if (stop) onPointerHold?.(stop);
    return describe(info, held.handle.receipt);
  } catch (error) {
    if (!dispatched || cancelSignal.aborted) throw error;
    return describe(info, { dispatched: 'unknown', error: error.message });
  }
}

async function update(context, scope, request) {
  const { features, tabId, origin } = scope;
  const { input, signal, cancelSignal } = request;
  const stop = features.disposer(slot);
  if (!stop) {
    if (input.action === 'release') throw new Error(noPress);
    return undefined;
  }
  const { handle, position } = await features.start(slot, {
    signal,
    lifetime: scope.documentSignal,
    create: async () => {
      throw new Error(noPress);
    },
  });
  const point = input.point ?? position.point;
  const modifiers = input.modifiers ?? position.modifiers;
  const options = {
    signal,
    position: { point, modifiers },
    check: checkedPoint(scope, request, point),
    dialogOpening: pointerDialogOpening(context.dialogs, tabId),
  };
  const release = input.action === 'release';
  const activation =
    release && watchActivation(context, { tabId, origin, action: gestures[position.button] }, cancelSignal);
  try {
    const receipt = await handle[input.action](options);
    if (!release && receipt.dispatched === true) Object.assign(position, options.position);
    const outcome = activation ? await clickOutcome(receipt, activation) : receipt;
    return describe({ tabId, action: input.action, button: position.button, point, modifiers }, outcome);
  } finally {
    if (activation) activation.stop();
    if (release) await stop();
  }
}

export async function heldPointerAction(context, scope, request) {
  const { action } = request.input;
  if (!heldActions.has(action)) return undefined;
  if (!context.nativeInput.beginPointer) throw new Error('Separate mouse events are unavailable in this browser.');
  const receipt = await (action === 'press' ? press(context, scope, request) : update(context, scope, request));
  if (receipt) record(context, 'activityCoordinatePointer', { origin: scope.origin });
  return receipt;
}

const pointerTools = new Set(['browser_click', 'browser_drag', 'browser_hover', 'browser_pointer', 'browser_dismiss']);

export function assertNoPointerHold({ tabs }, name, input) {
  if (!pointerHoldDisposer(tabs.get(input.tabId))) return;
  const otherMouse = name === 'browser_mouse' && !heldActions.has(input.action);
  const pointerUpload = name === 'browser_upload' && (input.chooser || input.drop);
  if (pointerTools.has(name) || otherMouse || pointerUpload) {
    throw new Error('Release the held mouse button with browser_mouse action release before another pointer action.');
  }
}
