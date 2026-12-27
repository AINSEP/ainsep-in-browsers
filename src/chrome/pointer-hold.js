import { acquireDebugger, untilCancelled } from './debugger-lease.js';
import { hiddenPageInput } from './hidden-page.js';
import { raceNativeInput } from './input-common.js';
import { pointerModifierMask } from './keyboard-input.js';

// DOM buttons masks for the primary, secondary and auxiliary buttons.
const buttons = { left: 1, right: 2, middle: 4 };
function event(type, { point, button, modifiers }) {
  return {
    type,
    x: point.x,
    y: point.y,
    button,
    buttons: type === 'mouseReleased' ? 0 : buttons[button],
    modifiers: pointerModifierMask(modifiers),
    clickCount: type === 'mouseMoved' ? 0 : 1,
  };
}

function release(state, send, position) {
  if (!state.held) return;
  state.held = false;
  return send('Input.dispatchMouseEvent', event('mouseReleased', position));
}

async function cancelHold(state, { send }) {
  if (!state.held) return;
  state.held = false;
  try {
    await send('Input.cancelDragging');
  } finally {
    // Chrome determines click eligibility on mouse down, even under pointer capture. Reset it outside the viewport.
    const position = { ...state, point: { x: -40, y: -40 } };
    await send('Input.dispatchMouseEvent', { ...event('mousePressed', position), clickCount: 0 });
    await send('Input.dispatchMouseEvent', { ...event('mouseReleased', position), clickCount: 0 });
  }
}

function deliver(lease, request, perform) {
  const opening = request.dialogOpening?.();
  // A watched dialog can block the renderer. The grant still owns the press after the call returns.
  const session = { send: lease.send, close: () => undefined };
  const work = raceNativeInput(session, perform, { opening, input: 'pointer' });
  return untilCancelled(work, request.signal).finally(() => opening?.close());
}

function handle(lease, state, receipt) {
  return {
    receipt,
    async move(request) {
      const position = { ...state, ...request.position };
      return deliver(lease, request, async (_send, sendApproved) => {
        await request.check();
        await sendApproved('Input.dispatchMouseEvent', event('mouseMoved', position));
        Object.assign(state, position);
        return { dispatched: true, trusted: true };
      });
    },
    async release(request) {
      const position = { ...state, ...request.position };
      try {
        return await deliver(lease, request, async (_send, sendApproved) => {
          await request.check();
          await release(state, sendApproved, position);
          return { dispatched: true, trusted: true };
        });
      } finally {
        await lease.close();
      }
    },
    close: lease.close,
  };
}

export async function beginPointer(api, request) {
  const { tabId, lifetime, onClose, point, button, modifiers } = request;
  const state = { point, button, modifiers, held: false };
  const hiddenPage = hiddenPageInput(api, tabId);
  const lease = await acquireDebugger(api, {
    tabId,
    kind: 'pointerHold',
    signal: lifetime,
    onClose,
    cleanup: async (session) => {
      try {
        await cancelHold(state, session);
      } finally {
        await hiddenPage.restore(session);
      }
    },
  });
  try {
    const receipt = await deliver(lease, request, async (send, sendApproved) => {
      await hiddenPage.prepare(send);
      await request.check();
      state.held = true;
      request.onDispatch?.();
      await sendApproved('Input.dispatchMouseEvent', event('mousePressed', state));
      return { dispatched: true, trusted: true };
    });
    return handle(lease, state, { ...receipt, trusted: true });
  } catch (error) {
    const { held } = state;
    await lease.close();
    if (!held || request.cancelSignal?.aborted) throw error;
    return handle(lease, state, { dispatched: 'unknown', trusted: true, error: error.message });
  }
}
