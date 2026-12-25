import { minNativeDragDistance } from '../protocol/limits.js';
import { withDebugger } from './debugger-lease.js';
import { chooserFrames, fillClickedChooser, quietly, watchFileChooser } from './file-chooser.js';
import { hiddenPageInput } from './hidden-page.js';
import { dialogBeforeInput, inputGuard, raceNativeInput, validPoint } from './input-common.js';
import { insertText, pressKeys, typeText } from './keyboard-input.js';
import { keepPressed, pageLeftWhileHeld } from '../webext/held-press.js';
import { beginPointer, pointerModifierMask } from './pointer-hold.js';
import { wheel } from './wheel-input.js';

const motionSteps = 8;
const maxTargetMovement = 2;
const keyCodes = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35,
  Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
};
const shiftKeys = ['Tab', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

function keyEvent(code, virtualKey, /** @type {{key: string, shift?: boolean, text?: string, release?: boolean}} */ { shift = false, key, text, release = false }) {
  return { type: release ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
    code, key, modifiers: shift ? 8 : 0, windowsVirtualKeyCode: virtualKey, ...(text !== undefined && { text }) };
}

function distance(first, second) {
  return Math.hypot(second.x - first.x, second.y - first.y);
}

function dispatchShiftRelease(modifier, send) {
  if (!modifier.down) return;
  const reply = send('Input.dispatchKeyEvent', keyEvent('ShiftLeft', 16, { key: 'Shift', release: true }));
  modifier.down = false;
  return reply;
}

async function releaseShift({ guard, key, verify, modifier, send }) {
  try {
    await guard();
    if (key !== 'Tab') await verify();
    await dispatchShiftRelease(modifier, send);
  } catch {
    // The original document or debugger session may no longer be available.
  }
}

async function releaseShiftEarly(modifier, send) {
  try {
    await dispatchShiftRelease(modifier, send);
  } catch {
    // The debugger may have detached or refused the release.
  }
}

/**
 * @typedef {import('./input-common.js').DialogOpening} DialogOpening
 * @typedef {import('./input-common.js').DebuggerSession} DebuggerSession
 */

async function dispatchKeyPress({ send, sendApproved, signal, guard, prepare, verify, key, virtualKey, keyName, text, shift, modifier }) {
  await guard();
  await prepare();
  await guard();
  const dispatch = (event) => send('Input.dispatchKeyEvent', event);
  let started = false;
  let completed = false;
  try {
    await verify();
    signal?.throwIfAborted();
    if (shift) {
      const reply = dispatch(keyEvent('ShiftLeft', 16, { shift: true, key: 'Shift' }));
      modifier.down = true;
      await reply;
      await guard();
      await verify();
    }
    signal?.throwIfAborted();
    started = true;
    await sendApproved('Input.dispatchKeyEvent', keyEvent(key, virtualKey, { shift, key: keyName, text }));
    await guard();
    if (key !== 'Tab') await verify();
    signal?.throwIfAborted();
    await dispatch(keyEvent(key, virtualKey, { shift, key: keyName, release: true }));
    completed = true;
    return { dispatched: true, observed: 'Chrome received the approved key press. Check the page for its resulting state.' };
  } catch (error) {
    if (!started) throw error;
    return { dispatched: 'unknown', observed: 'Chrome may have received the key press. Inspect the page before retrying.' };
  } finally {
    if (completed && modifier.down) {
      // A keyup clears Shift in the original document after the approved sequence.
      await releaseShift({ guard, key, verify, modifier, send });
    }
    void releaseShiftEarly(modifier, send);
  }
}

async function keyboard(api, { tabId, signal, check, prepare, verify, key, shift = false, opening }) {
  if (!Object.hasOwn(keyCodes, key) || (shift && !shiftKeys.includes(key))) throw new Error('Choose a supported native key.');
  const virtualKey = keyCodes[key];
  const keyName = key === 'Space' ? ' ' : key;
  const text = key === 'Space' ? ' ' : key === 'Enter' ? '\r' : undefined;
  const guard = inputGuard(signal, check);
  await guard();
  const modifier = { down: false };
  const hiddenPage = hiddenPageInput(api, tabId);
  // Aborting the lease can bypass dispatch's finally while Chrome owes a reply.
  const release = ({ send }) => releaseShiftEarly(modifier, send);
  const cleanup = (lease) => Promise.all([release(lease), hiddenPage.restore(lease)]);
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    return raceNativeInput(session, async (send, sendApproved) => {
      await hiddenPage.prepare(send);
      return dispatchKeyPress({
        send, sendApproved, signal, guard: guarded, prepare, verify, key, virtualKey, keyName, text, shift, modifier,
      });
    }, { opening, input: 'keyboard', beforeClose: release });
  });
}

function bindPointResolver(guard) {
  return async function resolvePoint(resolve, reveal = false) {
    await guard();
    const point = await resolve(reveal);
    if (!validPoint(point)) throw new Error('The pointer target is outside the supported viewport.');
    await guard();
    return point;
  };
}

// Only the caller's own cancellation skips the receipt; a navigation abort after a press still reports it.
function pressFailure(error, cancelSignal, receipt = 'Chrome may have received a button press.') {
  if (cancelSignal?.aborted) return error;
  return new Error(`${receipt} ${error.message} Inspect the page before retrying.`, { cause: error });
}

async function clickPointer({ gesture, mouse, resolvePoint, start, cancelSignal }) {
  const { button, buttons, count, name } = {
    click: { button: 'left', buttons: 1, count: 1, name: 'click' },
    double: { button: 'left', buttons: 1, count: 2, name: 'double-click' },
    right: { button: 'right', buttons: 2, count: 1, name: 'right-click' },
    middle: { button: 'middle', buttons: 4, count: 1, name: 'middle-click' }, // DOM auxiliary button mask.
  }[gesture];
  let firstPoint;
  let started = false;
  let completed = 0;
  try {
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      const from = await resolvePoint(start);
      firstPoint ??= from;
      if (distance(firstPoint, from) > maxTargetMovement) throw new Error('The target moved during the click sequence.');
      started = true;
      await mouse('mousePressed', from, { button, buttons, clickCount, approved: true });
      const to = await resolvePoint(start);
      if (distance(from, to) > maxTargetMovement) throw new Error('The target moved before the button could be released.');
      await mouse('mouseReleased', to, { button, clickCount });
      completed++;
    }
  } catch (error) {
    if (!started) throw error;
    throw pressFailure(error, cancelSignal, completed ? 'Chrome received the first click.' : undefined);
  }
  return { dispatched: true, observed: `Chrome received the approved ${name}. Check the page for its resulting state.` };
}

async function holdPointer({ holdMs, mouse, resolvePoint, start, signal, cancelSignal, press }) {
  const point = await resolvePoint(start);
  // The cleanup releases a button that is still recorded here, so record it before Chrome can receive the press.
  press.heldAt = { x: point.x, y: point.y };
  try {
    await mouse('mousePressed', point, { button: 'left', buttons: 1, clickCount: 1, approved: true });
    if (!(await keepPressed(holdMs, { signal, cancelSignal }))) return pageLeftWhileHeld;
    // A control can move or disappear once the hold completes, so release where the press was.
    await mouse('mouseReleased', point, { button: 'left', clickCount: 1 });
  } catch (error) {
    throw pressFailure(error, cancelSignal);
  }
  press.heldAt = undefined;
  return { dispatched: true, observed: `Chrome held the button down for ${holdMs} ms and released it. Check the page for its resulting state.` };
}

async function dragPointer({ mouse, resolvePoint, start, end, guard, signal, checkMotion, press }) {
  const from = await resolvePoint(start);
  const to = await resolvePoint(end);
  if (distance(from, to) < minNativeDragDistance) throw new Error('Choose a drag source and destination at different positions.');
  await guard();

  press.dragging = true;
  await mouse('mousePressed', from, { button: 'left', buttons: 1, clickCount: 1, approved: true });
  for (let step = 1; step < motionSteps; step++) {
    await guard();
    await checkMotion?.();
    signal?.throwIfAborted();
    await mouse('mouseMoved', {
      x: from.x + (to.x - from.x) * step / motionSteps,
      y: from.y + (to.y - from.y) * step / motionSteps,
    }, { button: 'left', buttons: 1 });
  }

  const arrival = await resolvePoint(end);
  await mouse('mouseMoved', arrival, { button: 'left', buttons: 1 });
  const final = await resolvePoint(end);
  if (distance(arrival, final) > maxTargetMovement) throw new Error('The destination moved during the drag.');
  await guard();
  await mouse('mouseReleased', final, { button: 'left', clickCount: 1 });
  press.dragging = false;
  return { dispatched: true, observed: 'Chrome received the drag and release. Check the page for its resulting state.' };
}

/**
 * @typedef {{x: number, y: number}} Point
 * @typedef {(reveal: boolean) => Point | Promise<Point>} PointReader
 * @typedef {object} PointerDispatchOptions
 * @property {ReturnType<typeof bindPointResolver>} resolvePoint
 * @property {PointReader} start
 * @property {PointReader} [end]
 * @property {'click' | 'double' | 'right' | 'middle'} [gesture]
 * @property {string[]} [modifiers]
 * @property {AbortSignal} [signal]
 * @property {AbortSignal} [cancelSignal]
 * @property {() => Promise<void>} guard
 * @property {() => void | Promise<void>} [checkMotion]
 * @property {number} [holdMs] How long a click keeps the button down.
 * @property {{dragging?: boolean, heldAt?: Point}} press What the cleanup has to end if the input stops early.
 */

async function dispatchPointer(
  send, sendApproved,
  /** @type {PointerDispatchOptions} */ { resolvePoint, start, end, gesture, holdMs, signal, cancelSignal, guard, checkMotion, press, modifiers },
) {
  const mask = pointerModifierMask(modifiers);
  function mouse(type, point, { button = 'none', buttons = 0, clickCount = 0, approved = false }) {
    const dispatch = approved ? sendApproved : send;
    return dispatch('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button, buttons, clickCount, ...(modifiers && { modifiers: mask }) });
  }

  if (end) await resolvePoint(end, true);
  await resolvePoint(start, true);
  if (end) await resolvePoint(end);
  const initial = await resolvePoint(start);
  await mouse('mouseMoved', initial, { approved: !gesture && !end });
  if (holdMs) return holdPointer({ holdMs, mouse, resolvePoint, start, signal, cancelSignal, press });
  if (gesture) return clickPointer({ gesture, mouse, resolvePoint, start, cancelSignal });
  if (!end) {
    await guard();
    return { dispatched: true, observed: 'Chrome received a hover at the approved target.' };
  }
  return dragPointer({ mouse, resolvePoint, start, end, guard, signal, checkMotion, press });
}

async function captureWithDialog(dialogOpening, capture) {
  const opening = dialogOpening?.();
  if (!opening) return capture();
  try {
    return await new Promise((resolve, reject) => {
      void opening.result.then(() => reject(dialogBeforeInput('pointer')), reject);
      void Promise.resolve(capture()).then(resolve, reject);
    });
  } finally {
    opening.close();
  }
}

/**
 * @typedef {object} PointerApproval
 * @property {Point} start
 * @property {Point} [end]
 * @property {DebuggerSession} session
 * @property {(capture: () => unknown) => Promise<unknown>} captureImage
 *
 * @typedef {PointerDispatchOptions & {
 *   approve?: (approval: PointerApproval) => unknown,
 *   dialogOpening?: () => DialogOpening | undefined,
 *   hiddenPage: ReturnType<typeof hiddenPageInput>,
 * }} PointerMoveOptions
 */

async function movePointer(session, /** @type {PointerMoveOptions} */ { approve, dialogOpening, hiddenPage, ...options }) {
  const { resolvePoint, start, end } = options;
  if (approve) {
    // Let the Chrome debugger banner settle before comparing the captured viewport.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const first = await resolvePoint(start);
    const second = end && await resolvePoint(end);
    await approve({ start: first, end: second, session, captureImage: captureWithDialog.bind(null, dialogOpening) });
  }
  const opening = dialogOpening?.();
  try {
    return await raceNativeInput(session, async (send, sendApproved) => {
      await hiddenPage.prepare(send);
      return dispatchPointer(send, sendApproved, options);
    }, { opening, input: 'pointer' });
  } finally {
    opening?.close();
  }
}

function releaseHeld(/** @type {PointerDispatchOptions['press']} */ { heldAt }, { send }, modifiers) {
  if (!heldAt) return;
  return send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...heldAt, button: 'left', buttons: 0, clickCount: 1, ...(modifiers && { modifiers: pointerModifierMask(modifiers) }) });
}

async function pointer(api, { tabId, signal, cancelSignal = signal, check, start, end, gesture, holdMs, approve, checkMotion, dialogOpening, modifiers }) {
  if (gesture !== undefined && (end || !['click', 'double', 'right', 'middle'].includes(gesture))) {
    throw new Error('Choose a supported click gesture without a drag destination.');
  }

  const guard = inputGuard(signal, check);
  /** @type {PointerDispatchOptions['press']} */
  const press = {};
  const hiddenPage = hiddenPageInput(api, tabId);
  function cleanup(lease) {
    // A stale target or cancelled session must end an active drag without sending a drop.
    const ended = press.dragging && lease.send('Input.cancelDragging');
    return Promise.all([ended, releaseHeld(press, lease, modifiers), hiddenPage.restore(lease)]);
  }

  await guard();
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    const resolvePoint = bindPointResolver(guarded);
    return movePointer(session, { approve, resolvePoint, start, end, gesture, holdMs, signal, cancelSignal, guard: guarded, checkMotion, press, dialogOpening, hiddenPage, modifiers });
  });
}

async function upload(api, { tabId, signal, check, start, setFiles, dialogOpening, origin, childFrame }) {
  const guard = inputGuard(signal, check);
  await guard();
  const hiddenPage = hiddenPageInput(api, tabId);
  let intercepting = false;
  let domEnabled = false;
  // A surviving debugger lease keeps enabled domains and interception active after this lease closes.
  const cleanup = (lease) => Promise.all([
    domEnabled && quietly(() => lease.send('DOM.disable')),
    intercepting && quietly(() => lease.send('Page.setInterceptFileChooserDialog', { enabled: false })),
    hiddenPage.restore(lease),
  ]);
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, async (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    const resolvePoint = bindPointResolver(guarded);
    const chooser = watchFileChooser(api.debugger.onEvent, { tabId, signal });
    try {
      await session.acquireDomain('Page').ready;
      const frames = await chooserFrames(session, { childFrame, origin });
      intercepting = true;
      await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
      const receipt = await movePointer(session, {
        resolvePoint, start, gesture: 'click', signal, dialogOpening, guard: guarded, press: {}, hiddenPage,
      });
      if (receipt.requiresDialog) return receipt;
      const enableDom = () => {
        domEnabled = true;
        return session.send('DOM.enable');
      };
      return await fillClickedChooser(session, chooser, { frames, childFrame, setFiles, enableDom });
    } finally {
      chooser.close();
    }
  });
}

export function createInteractionDriver(api) {
  return {
    keyboard(args) { return keyboard(api, args); },
    beginPointer(args) { return beginPointer(api, args); },
    pointer(args) { return pointer(api, args); },
    upload(args) { return upload(api, args); },
    keys(args) { return pressKeys(api, args); },
    insertText(args) { return insertText(api, args); },
    typeText(args) { return typeText(api, args); },
    wheel(args) { return wheel(api, args); },
  };
}
