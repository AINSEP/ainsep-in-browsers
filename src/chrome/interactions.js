import { minNativeDragDistance } from '../protocol/limits.js';
import { withDebugger } from './debugger-lease.js';
import { dialogBeforeInput, inputGuard, raceNativeInput, validPoint } from './input-common.js';
import { insertText, pressKeys } from './keyboard-input.js';
import { wheel } from './wheel-input.js';

const motionSteps = 8;
const maxTargetMovement = 2;
// The debugger tags the input a page control's file chooser opened so the page can claim exactly that one.
const chooserAttribute = 'data-ainsep-file-chooser';
// A chooser opens from the click's own activation, so ten seconds covers a slow page without holding the tab.
const chooserTimeoutMs = 10_000;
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
  // Aborting the lease can bypass dispatch's finally while Chrome owes a reply.
  const cleanup = shift ? ({ send }) => { void releaseShiftEarly(modifier, send); } : undefined;
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    return raceNativeInput(session, (send, sendApproved) => dispatchKeyPress({
      send, sendApproved, signal, guard: guarded, prepare, verify, key, virtualKey, keyName, text, shift, modifier,
    }), { opening, input: 'keyboard', beforeClose: cleanup });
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

async function clickPointer({ gesture, mouse, resolvePoint, start, cancelSignal }) {
  const { button, buttons, count, name } = {
    click: { button: 'left', buttons: 1, count: 1, name: 'click' },
    double: { button: 'left', buttons: 1, count: 2, name: 'double-click' },
    right: { button: 'right', buttons: 2, count: 1, name: 'right-click' },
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
    // Only the caller's own cancellation skips the receipt; a navigation abort after a press still reports it.
    if (!started || cancelSignal?.aborted) throw error;
    const receipt = completed ? 'Chrome received the first click.' : 'Chrome may have received a button press.';
    throw new Error(`${receipt} ${error.message} Inspect the page before retrying.`, { cause: error });
  }
  return { dispatched: true, observed: `Chrome received the approved ${name}. Check the page for its resulting state.` };
}

async function dragPointer({ mouse, resolvePoint, start, end, guard, signal, checkMotion, drag }) {
  const from = await resolvePoint(start);
  const to = await resolvePoint(end);
  if (distance(from, to) < minNativeDragDistance) throw new Error('Choose a drag source and destination at different positions.');
  await guard();

  drag.pressed = true;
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
  drag.pressed = false;
  return { dispatched: true, observed: 'Chrome received the drag and release. Check the page for its resulting state.' };
}

/**
 * @typedef {{x: number, y: number}} Point
 * @typedef {(reveal: boolean) => Point | Promise<Point>} PointReader
 * @typedef {object} PointerDispatchOptions
 * @property {ReturnType<typeof bindPointResolver>} resolvePoint
 * @property {PointReader} start
 * @property {PointReader} [end]
 * @property {'click' | 'double' | 'right'} [gesture]
 * @property {AbortSignal} [signal]
 * @property {AbortSignal} [cancelSignal]
 * @property {() => Promise<void>} guard
 * @property {() => void | Promise<void>} [checkMotion]
 * @property {{pressed: boolean}} drag
 */

async function dispatchPointer(
  send, sendApproved,
  /** @type {PointerDispatchOptions} */ { resolvePoint, start, end, gesture, signal, cancelSignal, guard, checkMotion, drag },
) {
  function mouse(type, point, { button = 'none', buttons = 0, clickCount = 0, approved = false }) {
    const dispatch = approved ? sendApproved : send;
    return dispatch('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button, buttons, clickCount });
  }

  if (end) await resolvePoint(end, true);
  await resolvePoint(start, true);
  if (end) await resolvePoint(end);
  const initial = await resolvePoint(start);
  await mouse('mouseMoved', initial, { approved: !gesture && !end });
  if (gesture) return clickPointer({ gesture, mouse, resolvePoint, start, cancelSignal });
  if (!end) {
    await guard();
    return { dispatched: true, observed: 'Chrome received a hover at the approved target.' };
  }
  return dragPointer({ mouse, resolvePoint, start, end, guard, signal, checkMotion, drag });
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
 * }} PointerMoveOptions
 */

async function movePointer(session, /** @type {PointerMoveOptions} */ { approve, dialogOpening, ...options }) {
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
    return await raceNativeInput(session, (send, sendApproved) => dispatchPointer(send, sendApproved, options), { opening, input: 'pointer' });
  } finally {
    opening?.close();
  }
}

async function pointer(api, { tabId, signal, cancelSignal = signal, check, start, end, gesture, approve, checkMotion, dialogOpening }) {
  if (gesture !== undefined && (end || !['click', 'double', 'right'].includes(gesture))) {
    throw new Error('Choose a supported click gesture without a drag destination.');
  }

  const guard = inputGuard(signal, check);
  const drag = { pressed: false };
  function cancelDrag({ send }) {
    // A stale target or cancelled session must end an active drag without sending a drop.
    if (drag.pressed) return send('Input.cancelDragging');
  }

  await guard();
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup: end ? cancelDrag : undefined }, (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    const resolvePoint = bindPointResolver(guarded);
    return movePointer(session, { approve, resolvePoint, start, end, gesture, signal, cancelSignal, guard: guarded, checkMotion, drag, dialogOpening });
  });
}

function watchFileChooser(api, tabId, signal) {
  const queue = [];
  let waiter;
  let closed = false;
  let timer;
  const settle = (params) => {
    if (!waiter) return queue.push(params);
    const resolve = waiter;
    waiter = undefined;
    resolve(params);
  };
  const opened = (source, event, params) => {
    if (closed || source.tabId !== tabId || source.sessionId || event !== 'Page.fileChooserOpened') return;
    settle(params);
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    settle(undefined);
  };
  // Aborting the lease must release the wait, or the upload would hang after the session ends.
  api.debugger.onEvent.addListener(opened);
  signal?.addEventListener('abort', finish, { once: true });
  timer = setTimeout(finish, chooserTimeoutMs);
  return {
    next() {
      if (closed) return Promise.resolve(undefined);
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve) => { waiter = resolve; });
    },
    close() {
      finish();
      queue.length = 0;
      api.debugger.onEvent.removeListener(opened);
      signal?.removeEventListener('abort', finish);
    },
  };
}

async function quietly(run) {
  try {
    await run();
  } catch {
    // The debugger may have detached before a cleanup command.
  }
}

async function chooserNodeId(session, backendNodeId) {
  try {
    const { nodeIds } = await session.send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] });
    return nodeIds[0];
  } catch {
    // A chooser whose input was already replaced cannot be the approved target.
  }
}

function findFrame({ frame, childFrames = [] }, frameId) {
  if (frame.id === frameId) return frame;
  for (const child of childFrames) {
    const found = findFrame(child, frameId);
    if (found) return found;
  }
}

function frameOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    // A browser-internal frame has no web origin to match.
  }
}

async function frameMatches(session, frameId, origin) {
  if (!origin) return true;
  const { frameTree } = await session.send('Page.getFrameTree');
  const frame = findFrame(frameTree, frameId);
  return Boolean(frame) && frameOrigin(frame.url) === origin;
}

// Take the first chooser that opened in a frame of the approved origin, not merely the first in the tab.
async function chooserInput(session, chooser, origin) {
  // DOM maps backend ids to the frontend ids its commands use only after the document is requested.
  await session.send('DOM.getDocument', { depth: 0 });
  for (;;) {
    const opened = await chooser.next();
    if (!opened) return;
    if (!opened.backendNodeId) continue;
    if (!(await frameMatches(session, opened.frameId, origin))) continue;
    const nodeId = await chooserNodeId(session, opened.backendNodeId);
    if (!nodeId) continue;
    return { nodeId, mode: opened.mode };
  }
}

async function claimChooserInput(session, chooser, origin) {
  await session.send('DOM.enable');
  try {
    const input = await chooserInput(session, chooser, origin);
    if (!input) return;
    const token = crypto.randomUUID();
    await session.send('DOM.setAttributeValue', { nodeId: input.nodeId, name: chooserAttribute, value: token });
    return { token, mode: input.mode };
  } finally {
    await quietly(() => session.send('DOM.disable'));
  }
}

async function upload(api, { tabId, signal, check, start, setFiles, dialogOpening, origin }) {
  const guard = inputGuard(signal, check);
  await guard();
  return withDebugger(api, { tabId, signal, kind: 'operation' }, async (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    const resolvePoint = bindPointResolver(guarded);
    const chooser = watchFileChooser(api, tabId, signal);
    try {
      await session.send('Page.enable');
      await session.send('Page.setInterceptFileChooserDialog', { enabled: true });
      const receipt = await movePointer(session, {
        resolvePoint, start, gesture: 'click', signal, dialogOpening, guard: guarded, drag: { pressed: false },
      });
      if (receipt.requiresDialog) return receipt;
      const claimed = await claimChooserInput(session, chooser, origin);
      session.check();
      if (!claimed) throw new Error('The control did not open a file chooser. Choose a control that starts an upload.');
      return await setFiles(claimed);
    } finally {
      chooser.close();
      // The session detaches with its last lease, and a shared dialog watch keeps the Page domain it enabled.
      await quietly(() => session.send('Page.setInterceptFileChooserDialog', { enabled: false }));
    }
  });
}

export function createInteractionDriver(api) {
  return {
    keyboard(args) { return keyboard(api, args); },
    pointer(args) { return pointer(api, args); },
    upload(args) { return upload(api, args); },
    keys(args) { return pressKeys(api, args); },
    insertText(args) { return insertText(api, args); },
    wheel(args) { return wheel(api, args); },
  };
}
