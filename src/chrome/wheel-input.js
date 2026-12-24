import { withDebugger } from './debugger-lease.js';
import { hiddenPageInput } from './hidden-page.js';
import { inputGuard, raceNativeInput, validPoint } from './input-common.js';

// Chrome's wheel deltas are CSS pixels. A positive deltaY scrolls down and a positive deltaX scrolls right.
const wheelDirections = new Map([
  ['up', { x: 0, y: -1 }],
  ['down', { x: 0, y: 1 }],
  ['left', { x: -1, y: 0 }],
  ['right', { x: 1, y: 0 }],
]);

async function dispatchWheel({ send, sendApproved }, { guard, point, delta }) {
  const position = { x: point.x, y: point.y };
  await guard();
  // Move the pointer first so the page scrolls the element under it, as a real wheel does.
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    ...position,
    button: 'none',
    buttons: 0,
    clickCount: 0,
  });
  await guard();
  await sendApproved('Input.dispatchMouseEvent', { type: 'mouseWheel', ...position, deltaX: delta.x, deltaY: delta.y });
  return {
    dispatched: true,
    observed: 'Chrome received the approved wheel scroll. Check the page for its new position.',
  };
}

export async function wheel(api, { tabId, signal, check, point, direction, pixels, dialogOpening }) {
  const unit = wheelDirections.get(direction);
  if (!unit || !Number.isSafeInteger(pixels) || pixels < 1)
    throw new Error('Choose a supported scroll direction and distance.');
  if (!validPoint(point)) throw new Error('The pointer target is outside the supported viewport.');
  const delta = { x: unit.x * pixels, y: unit.y * pixels };
  const guard = inputGuard(signal, check);
  await guard();
  const hiddenPage = hiddenPageInput(api, tabId);
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup: hiddenPage.restore }, async (session) => {
    const guarded = async () => {
      session.check();
      await guard();
    };
    const opening = dialogOpening?.();
    try {
      return await raceNativeInput(
        session,
        async (send, sendApproved) => {
          await hiddenPage.prepare(send);
          await hiddenPage.expectScroll();
          const receipt = await dispatchWheel({ send, sendApproved }, { guard: guarded, point, delta });
          await hiddenPage.settle();
          return receipt;
        },
        { opening, input: 'pointer' },
      );
    } finally {
      opening?.close();
    }
  });
}
