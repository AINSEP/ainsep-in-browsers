import { withBrowserDeadline } from '../core/browser-deadline.js';
import { syntheticInput } from '../core/page/synthetic-input.js';
import { keepPressed, pageLeftWhileHeld } from '../webext/held-press.js';
import {
  modifierKeys,
  pacedSteps,
  parseKeys,
  pressedKey,
  repeatSequence,
  textSteps,
  typedSummary,
} from '../webext/key-presses.js';

const gestures = new Set(['click', 'double', 'right', 'middle']);
// A positive deltaY scrolls down and a positive deltaX scrolls right, in CSS pixels.
const wheelDirections = new Map([
  ['up', { x: 0, y: -1 }],
  ['down', { x: 0, y: 1 }],
  ['left', { x: -1, y: 0 }],
  ['right', { x: 1, y: 0 }],
]);
const untrusted =
  'The events are synthetic (isTrusted is false), so a page that ignores untrusted input may not react. Check the page for its resulting state.';

// Pin the frame inventory before a synthetic gesture. Recheck each parent before following a frame hop.
async function pinFrames(api, tabId, guard) {
  const frames = await api.webNavigation.getAllFrames({ tabId });
  await guard();
  let parent;
  return async (frameId) => {
    const frame = frames?.find(
      (item) => item.frameId === frameId && (!item.documentLifecycle || item.documentLifecycle === 'active'),
    );
    if (!frame?.documentId || (parent && frame.parentFrameId !== parent.frameId))
      throw new Error('The target frame changed before input.');
    parent = frame;
    await guard();
    return frame.documentId;
  };
}

async function injectFrame(api, { target, operation }) {
  const [entry] = await api.scripting.executeScript({
    target,
    func: syntheticInput,
    args: [operation],
  });
  const result = entry?.result;
  if (!result) throw new Error('The page did not accept the synthetic input.');
  if (result.error) {
    const error = new Error(result.error);
    if (operation.ref) error.name = 'PageOperationError';
    throw error;
  }
  return result;
}

// Starts in the main frame and follows each nested frame the page reports under the point or focus.
async function runSynthetic(
  api,
  tabId,
  /** @type {{beforeFrame?: Function, startFrame?: number, kind: string, [key: string]: unknown}} */ {
    beforeFrame,
    startFrame = 0,
    ...operation
  },
) {
  let frameId = startFrame;
  const visited = new Set();
  while (!visited.has(frameId)) {
    visited.add(frameId);
    const documentId = beforeFrame && (await beforeFrame(frameId));
    const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] };
    const result = await injectFrame(api, { target, operation });
    if (!result.frame) return result;
    const { frameId: child, ...local } = result.frame;
    if (!Number.isInteger(child) || child < 0) throw new Error('Firefox could not identify the nested frame.');
    frameId = child;
    operation = { ...operation, ...local };
  }
  throw new Error('Firefox reported a cycle in the nested frames.');
}

function guardWith(signal, check) {
  return async function guard() {
    signal?.throwIfAborted();
    await check();
    signal?.throwIfAborted();
  };
}

function validPoint(point) {
  return [point?.x, point?.y].every((value) => Number.isFinite(value) && value >= 0);
}

function pointResolver(guard) {
  return async function resolvePoint(resolve, reveal = false) {
    await guard();
    const point = await resolve(reveal);
    if (!validPoint(point)) throw new Error('The pointer target is outside the supported viewport.');
    await guard();
    return { x: point.x, y: point.y };
  };
}

function receipt(result, input) {
  return {
    ...result,
    dispatched: result.inserted !== false,
    trusted: false,
    observed: `Firefox dispatched synthetic ${input} events. ${untrusted}`,
  };
}

// A dialog opened by the page blocks the injected script, so its reply only arrives after the dialog closes.
async function dispatch(opening, run) {
  if (!opening) return run();
  const dialog = opening.result.then(() => ({
    dispatched: 'queued',
    requiresDialog: true,
    trusted: false,
    observed: 'A JavaScript dialog opened during synthetic input. Handle it before continuing.',
  }));
  return Promise.race([run(), dialog]);
}

// Scrolls both targets into view, lets the controller check the screenshot, then reads where they finally are.
async function resolveTargets(resolvePoint, { start, end, verifyPicture }) {
  if (end) await resolvePoint(end, true);
  await resolvePoint(start, true);
  if (verifyPicture) {
    // The first read of each point pins its element in the page, so a later swap is refused.
    await resolvePoint(start);
    if (end) await resolvePoint(end);
    await verifyPicture({ captureImage: (capture) => capture() });
  }
  return { point: await resolvePoint(start), destination: end && (await resolvePoint(end)) };
}

// The document can be gone by the time of the release, and its pressed button with it.
async function releaseHeld(api, target) {
  try {
    return await injectFrame(api, { target, operation: { kind: 'pointer', action: 'release' } });
  } catch {
    return undefined;
  }
}

// Presses and releases in two injections, so the page runs its own timers while the button is down.
async function holdPointer(api, { tabId, operation, holdMs, signal, cancelSignal }) {
  let documentId;
  const beforeFrame = async (frameId) => (documentId = await operation.beforeFrame(frameId));
  const pressed = await runSynthetic(api, tabId, { ...operation, action: 'press', beforeFrame });
  let held;
  let released;
  try {
    held = await keepPressed(holdMs, { signal, cancelSignal });
  } finally {
    released = await releaseHeld(api, { tabId, documentIds: [documentId] });
  }
  if (!held || !released) return { ...pageLeftWhileHeld, trusted: false };
  return receipt({ ...pressed, ...released }, `press, ${holdMs} ms hold and release`);
}

async function pointer(
  api,
  {
    tabId,
    signal,
    cancelSignal = signal,
    check,
    start,
    end,
    gesture,
    holdMs,
    verifyPicture,
    checkMotion,
    dialogOpening,
    modifiers,
    targetRef,
  },
) {
  if (gesture !== undefined && (end || !gestures.has(gesture))) {
    throw new Error('Choose a supported click gesture without a drag destination.');
  }
  const guard = guardWith(signal, check);
  const { point, destination } = await resolveTargets(pointResolver(guard), { start, end, verifyPicture });
  await checkMotion?.();
  await guard();
  const action = destination ? 'drag' : (gesture ?? 'hover');
  const beforeFrame = await pinFrames(api, tabId, guard);
  const operation = pointerOperation({ action, point, destination, modifiers, targetRef, beforeFrame });
  const opening = dialogOpening?.();
  try {
    return await dispatch(opening, async () =>
      holdMs
        ? holdPointer(api, { tabId, operation, holdMs, signal, cancelSignal })
        : receipt(await runSynthetic(api, tabId, operation), 'pointer'),
    );
  } finally {
    opening?.close();
  }
}

function pointerOperation({ action, point, destination, modifiers, targetRef, beforeFrame }) {
  return {
    kind: 'pointer',
    action,
    point,
    end: destination,
    ...(modifiers && { modifiers }),
    ...(targetRef && { targetRef }),
    beforeFrame,
  };
}

function waitForSyntheticInput(promise, signal) {
  const { promise: aborted, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', abort));
}

function pointerStep(api, request, { action, point, modifiers, beforeFrame, pressId }) {
  const opening = request.dialogOpening?.();
  const run = async () => {
    await request.check();
    const operation = { kind: 'pointer', action, point, modifiers, beforeFrame, pressId, button: request.button };
    return receipt(await runSynthetic(api, request.tabId, operation), 'pointer');
  };
  return waitForSyntheticInput(dispatch(opening, run), request.signal).finally(() => opening?.close());
}

function cleanupPress(api, operation, target) {
  // A modal can prevent the old document from answering. The browser can still run the queued release afterward.
  return withBrowserDeadline(injectFrame(api, { target, operation }), 'The held pointer did not answer.');
}

async function beginPointer(api, request) {
  const { tabId, point, modifiers, lifetime, pressId } = request;
  const pin = await pinFrames(api, tabId, guardWith(lifetime, request.check));
  let documentId;
  let closed;
  function close() {
    if (!documentId) return;
    const target = { tabId, documentIds: [documentId] };
    const operation = { kind: 'pointer', action: 'release', cleanup: true, pressId };
    closed ??= cleanupPress(api, operation, target).catch(() => undefined);
    return closed;
  }
  const beforeFrame = async (frameId) => {
    documentId = await pin(frameId);
    request.onDispatch?.();
    return documentId;
  };
  try {
    const start = { action: 'press', point, modifiers, beforeFrame, pressId };
    const result = await pointerStep(api, { ...request, signal: lifetime }, start);
    const released = () => {
      closed ??= Promise.resolve();
    };
    return heldPointer(api, { tabId, pressId, close, result, released });
  } catch (error) {
    await close();
    throw error;
  }
}

function heldPointer(api, { tabId, pressId, close, result, released }) {
  async function step(action, request) {
    const beforeFrame = await pinFrames(api, tabId, guardWith(request.signal, request.check));
    return pointerStep(api, { ...request, tabId }, { action, ...request.position, beforeFrame, pressId });
  }
  return {
    receipt: result,
    close,
    move: (request) => step('move', request),
    async release(request) {
      const receipt = await step('release', request);
      if (receipt.dispatched === true) released();
      return receipt;
    },
  };
}

function syntheticPress(press) {
  const { key, code, keyCode, text } = pressedKey(press);
  const held = new Set(press.modifiers);
  const modifiers = press.modifiers.map((name) => {
    const { code: modifierCode, keyCode: modifierKeyCode } = modifierKeys.get(name);
    return { key: name, code: modifierCode, keyCode: modifierKeyCode };
  });
  return {
    key,
    code,
    keyCode,
    text,
    ctrl: held.has('Control'),
    alt: held.has('Alt'),
    shift: held.has('Shift'),
    meta: held.has('Meta'),
    command: held.has('Control') || held.has('Meta'),
    modifiers,
  };
}

async function sendKeys(api, { tabId, presses, opening, beforeFrame, startFrame }) {
  const operation = { kind: 'keys', presses, beforeFrame, startFrame };
  return dispatch(opening, async () => receipt(await runSynthetic(api, tabId, operation), 'keyboard'));
}

async function enterTarget(api, { tabId, documentId, ref, enterToken, signal, verify }) {
  const target = { tabId, documentIds: [documentId] };
  const presses = parseKeys('Enter').map(syntheticPress);
  const operation = { kind: 'keys', ref, presses, ...(enterToken && { enterToken }) };
  await verify();
  signal.throwIfAborted();
  try {
    const result = await waitForSyntheticInput(injectFrame(api, { target, operation }), signal);
    return receipt(result, 'keyboard');
  } catch (error) {
    // The renderer can disappear after the key submitted the page.
    if (error.name === 'PageOperationError') throw error;
    return { dispatched: 'unknown', trusted: false, error: error.message };
  }
}

async function keyboard(api, { tabId, frameId, signal, check, prepare, verify, key, shift, opening }) {
  const presses = parseKeys(`${shift ? 'shift+' : ''}${key}`).map(syntheticPress);
  const guard = guardWith(signal, check);
  await guard();
  await prepare();
  await guard();
  await verify();
  await guard();
  const beforeFrame = await pinFrames(api, tabId, guard);
  // Keys start in the control's own frame, which may not be the one the top page reports as focused.
  return sendKeys(api, { tabId, presses, opening, beforeFrame, startFrame: frameId });
}

function checkFocus({ signal, check, verify }, press) {
  const guard = guardWith(signal, check);
  return async (frameId) => {
    await guard();
    const documentId = await verify?.(press, frameId);
    signal?.throwIfAborted();
    return documentId;
  };
}

async function keySequence(api, presses, options) {
  const { tabId, repeat } = options;
  const result = { presses: 0, canceled: 0, emulated: new Set() };
  try {
    for (const press of repeatSequence(presses, repeat)) {
      const step = await runSynthetic(api, tabId, {
        kind: 'keys',
        presses: [syntheticPress(press)],
        beforeFrame: checkFocus(options, press),
      });
      result.target ??= step.target;
      result.presses++;
      result.canceled += step.canceled;
      for (const emulation of step.emulated) result.emulated.add(emulation);
    }
  } catch (error) {
    if (!result.presses) throw error;
    return { dispatched: 'unknown', trusted: false, completedPresses: result.presses, error: error.message };
  }
  return receipt({ ...result, emulated: [...result.emulated] }, 'keyboard');
}

async function keys(api, options) {
  const presses = parseKeys(options.keys);
  return dispatch(options.opening, () => keySequence(api, presses, options));
}

async function insertText(api, options) {
  const { tabId, text, opening } = options;
  const operation = { kind: 'text', text, beforeFrame: checkFocus(options) };
  return dispatch(opening, async () => receipt(await runSynthetic(api, tabId, operation), 'text input'));
}

function typeStep(api, options, { press, insert }) {
  const operation = press ? { kind: 'keys', presses: [syntheticPress(press)] } : { kind: 'text', text: insert };
  return runSynthetic(api, options.tabId, { ...operation, beforeFrame: checkFocus(options, press) });
}

function addTypedStep(result, { press }, step) {
  result.target ??= step.target;
  if (!press) {
    if (step.inserted !== false) result.inserted++;
    return;
  }
  result.presses++;
  result.canceled += step.canceled;
  for (const emulation of step.emulated) result.emulated.add(emulation);
}

async function typeSequence(api, options) {
  const result = { target: undefined, presses: 0, inserted: 0, canceled: 0, emulated: new Set() };
  try {
    for await (const step of pacedSteps(textSteps(options.text), options.pacing, options.signal))
      addTypedStep(result, step, await typeStep(api, options, step));
  } catch (error) {
    if (!result.presses && !result.inserted) throw error;
    return {
      dispatched: 'unknown',
      trusted: false,
      completedCharacters: result.presses + result.inserted,
      error: error.message,
      observed: 'Firefox may have received part of the typed text. Inspect the page before retrying.',
    };
  }
  return {
    target: result.target,
    dispatched: result.presses + result.inserted > 0,
    trusted: false,
    typedCharacters: result.presses,
    insertedCharacters: result.inserted,
    canceled: result.canceled,
    emulated: [...result.emulated],
    observed: `Firefox ${typedSummary(result.presses, result.inserted)}. ${untrusted}`,
  };
}

async function typeText(api, options) {
  return dispatch(options.opening, () => typeSequence(api, options));
}

async function wheel(api, { tabId, signal, check, point, direction, pixels, dialogOpening }) {
  const unit = wheelDirections.get(direction);
  if (!unit || !Number.isSafeInteger(pixels) || pixels < 1)
    throw new Error('Choose a supported scroll direction and distance.');
  if (!validPoint(point)) throw new Error('The pointer target is outside the supported viewport.');
  const guard = guardWith(signal, check);
  await guard();
  const operation = {
    kind: 'pointer',
    action: 'wheel',
    beforeFrame: await pinFrames(api, tabId, guard),
    point,
    delta: { x: unit.x * pixels, y: unit.y * pixels },
  };
  const opening = dialogOpening?.();
  try {
    return await dispatch(opening, async () => receipt(await runSynthetic(api, tabId, operation), 'wheel'));
  } finally {
    opening?.close();
  }
}

export function createSyntheticInput(api) {
  return {
    beginPointer: (args) => beginPointer(api, args),
    pointer: (args) => pointer(api, args),
    enterTarget: (args) => enterTarget(api, args),
    keyboard: (args) => keyboard(api, args),
    keys: (args) => keys(api, args),
    insertText: (args) => insertText(api, args),
    typeText: (args) => typeText(api, args),
    wheel: (args) => wheel(api, args),
  };
}
