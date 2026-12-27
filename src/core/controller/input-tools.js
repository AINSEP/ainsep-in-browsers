import { parseKeyboardKeys } from '../../protocol/keyboard.js';
import { frameChain } from '../frame-chain.js';
import { frameSite } from '../frame-site.js';
import { activeFrame } from '../scoped-document.js';
import { inEmbeddedFrames, pointThroughFrames } from './embedded-frames.js';
import {
  cancellation,
  documentLifetime,
  pointerDialogOpening,
  pointerReceipt,
  watchPointerActivation,
} from './native-tools.js';
import { heldPointerAction } from './pointer-session.js';
import { assertNoObservedDialog, documentScope } from './scopes.js';
import { record } from './sessions.js';

// One wheel scroll moves about a third of a typical viewport when the caller gives no distance.
const defaultScrollPixels = 300;
const gestures = new Set(['click', 'double', 'right', 'middle']);
async function focusedDocument(browser, scope, frameId) {
  if (frameId === 0) return scope;
  const frames = await browser.frames(scope.tabId);
  const frame = activeFrame(frames, frameId);
  const source = frame?.documentId && frameSite(frameChain(frames, frame.documentId));
  if (!source) throw new Error('The focused document changed before input.');
  return { documentId: frame.documentId, origin: source.origin };
}

function assertTypable({ sensitive, editable }, key) {
  if (sensitive && key !== 'Enter') throw new Error('Complete this sensitive action manually.');
  if (!key && editable === false) throw new Error('Focus a writable text field before inserting text.');
}

// Chords that write into the focused field as typing does: paste, undo, redo and Shift+Insert.
const insertsText = ({ key, modifiers }) =>
  (/^[vyz]$/iu.test(key) && modifiers.some((name) => name === 'Control' || name === 'Meta')) ||
  (key === 'Insert' && modifiers.includes('Shift'));

// Other named keys and chords move the focus or edit what is there, so they work in a secret field too.
const needsFocusCheck = (press) => !press?.key || press.printable || press.key === 'Enter' || insertsText(press);

function keyboardVerifier(browser, scope) {
  return async function verify(press, frameId = 0) {
    const { documentId, origin } = await focusedDocument(browser, scope, frameId);
    if (!needsFocusCheck(press)) return documentId;
    const key = press?.key;
    const operation = { kind: 'focus-sensitive', ...((key === 'Enter' || key === 'Space') && { key }) };
    const found = await browser.runInPage(scope.tabId, documentId, { ...operation, origin });
    const inside = await inEmbeddedFrames(browser, scope, { found, from: frameId, operation: () => operation });
    // Only the secret answer comes from inside a frame, so text still reaches an editor page in one.
    assertTypable({ ...found, sensitive: (inside ?? found).sensitive }, key);
    return documentId;
  };
}

async function typeOrInsert(nativeInput, options, { text, pacing }) {
  if (pacing === undefined) return nativeInput.insertText({ ...options, text });
  if (nativeInput.typeText) return nativeInput.typeText({ ...options, text, pacing });
  return { ...(await nativeInput.insertText({ ...options, text })), paced: false };
}

export async function keyboardInput(context, owner, { input: { tabId, keys, text, repeat = 1, pacing }, signal }) {
  const { nativeInput, browser, dialogs } = context;
  if (!nativeInput?.keys || !nativeInput.insertText) throw new Error('Keyboard input is unavailable in this browser.');
  const scope = await documentScope(context, owner, tabId);
  signal = documentLifetime(scope, signal);
  const { origin, check } = scope;
  await check();
  signal.throwIfAborted();
  assertNoObservedDialog(dialogs, tabId);
  const verify = keyboardVerifier(browser, scope);
  await verify(keys ? parseKeyboardKeys(keys)[0] : undefined);
  signal.throwIfAborted();
  const opening = dialogs?.opening(tabId);
  try {
    const options = { tabId, signal, check, opening, verify };
    const receipt = keys
      ? await nativeInput.keys({ ...options, keys, repeat, pressed: browser.spendApproval })
      : await typeOrInsert(nativeInput, options, { text, pacing });
    record(context, 'activityKeyboard', { origin });
    return { tabId, action: keys ? 'keys' : 'text', ...receipt };
  } finally {
    opening?.close();
  }
}

function dispatchMouse(nativeInput, input, { resolve, ...options }) {
  const { action, point, end, direction, pixels, holdMs, modifiers } = input;
  if (action === 'scroll') {
    const check = async () => {
      await options.check();
      await resolve(point);
    };
    return nativeInput.wheel({ ...options, check, point, direction, pixels });
  }
  const { activation, ...pointerOptions } = options;
  return pointerReceipt(nativeInput, activation, {
    ...pointerOptions,
    start: () => resolve(point),
    end: end && (() => resolve(end)),
    gesture: gestures.has(action) ? action : undefined,
    ...(modifiers && { modifiers }),
    holdMs,
  });
}

export async function mouseInput(context, owner, { input, signal, onPointerHold }) {
  const { tabId, action, pixels = defaultScrollPixels } = input;
  const { nativeInput, browser, dialogs } = context;
  if (!(action === 'scroll' ? nativeInput?.wheel : nativeInput?.pointer))
    throw new Error('Coordinate pointer input is unavailable in this browser.');
  const scope = await documentScope(context, owner, tabId);
  const cancelSignal = cancellation(signal);
  signal = documentLifetime(scope, signal);
  const { origin, documentId, check } = scope;
  // Scrolling and hovering press nothing, so only the other actions are followed into frames or ask before a delete.
  const passive = ['scroll', 'hover', 'move'].includes(action);
  const operation = { kind: 'coordinate-point', origin, ...(passive && { passive }) };
  const resolve = pointThroughFrames(context, { owner, scope, signal, clicks: !passive }, (point) =>
    browser.runInPage(tabId, documentId, { ...operation, point }),
  );
  const held = await heldPointerAction(context, scope, { input, signal, cancelSignal, resolve, onPointerHold });
  if (held) return held;
  await check();
  signal.throwIfAborted();
  assertNoObservedDialog(dialogs, tabId);
  await resolve(input.point);
  if (input.end) await resolve(input.end);
  signal.throwIfAborted();
  const activation = watchPointerActivation(
    context,
    { tabId, action, origin },
    {
      modifiers: input.modifiers,
      signal: cancelSignal,
    },
  );
  const receipt = await dispatchMouse(
    nativeInput,
    { ...input, pixels },
    { tabId, signal, cancelSignal, check, resolve, activation, dialogOpening: pointerDialogOpening(dialogs, tabId) },
  );
  record(context, 'activityCoordinatePointer', { origin });
  return { tabId, action, ...receipt };
}
