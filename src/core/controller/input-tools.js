import { parseKeyboardKeys } from '../../protocol/keyboard.js';
import { frameChain } from '../frame-chain.js';
import { frameSite } from '../frame-site.js';
import { activeFrame } from '../scoped-document.js';
import { ask } from './approvals.js';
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

// Long text is shortened in the approval card so the request stays readable.
const textPreviewLength = 80;
// One wheel scroll moves about a third of a typical viewport when the caller gives no distance.
const defaultScrollPixels = 300;
const gestures = new Set(['click', 'double', 'right', 'middle']);
const verbs = {
  click: 'Click',
  double: 'Double-click',
  right: 'Right-click',
  middle: 'Middle-click',
  hover: 'Hover',
  move: 'Move',
};

function describeKeyboard({ keys, repeat, text, pacing }, origin) {
  if (keys) return `Press ${keys.trim()}${repeat > 1 ? ` ×${repeat}` : ''} on ${origin}`;
  const characters = [...text];
  const count = `${characters.length} character${characters.length === 1 ? '' : 's'}`;
  const shown = characters.slice(0, textPreviewLength).join('');
  const preview = characters.length > textPreviewLength ? `${shown}…` : shown;
  const pace = pacing === undefined ? '' : ` with ${pacing} ms between keys`;
  return `Type ${count}${pace} into the focused element on ${origin}: “${preview}”`;
}

async function focusedDocument(browser, scope, frameId) {
  if (frameId === 0) return scope;
  const frames = await browser.frames(scope.tabId);
  const frame = activeFrame(frames, frameId);
  const source = frame?.documentId && frameSite(frameChain(frames, frame.documentId));
  if (!source) throw new Error('The focused document changed before input.');
  return { documentId: frame.documentId, origin: source.origin };
}

function keyboardVerifier(browser, scope) {
  return async function verify(press, frameId = 0) {
    const { documentId, origin } = await focusedDocument(browser, scope, frameId);
    const key = press?.key;
    if (key && !press.printable && key !== 'Enter') return documentId;
    const { sensitive, editable } = await browser.runInPage(scope.tabId, documentId, {
      kind: 'focus-sensitive',
      origin,
      ...(key === 'Enter' && { key }),
    });
    if (sensitive && key !== 'Enter') throw new Error('Complete this sensitive action manually.');
    if (!key && editable === false) throw new Error('Focus a writable text field before inserting text.');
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
  const description = describeKeyboard({ keys, repeat, text, pacing }, origin);
  if (!(await ask(context, { owner, tabId, origin, description, signal })))
    throw new Error('Keyboard input declined or cancelled.');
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
      ? await nativeInput.keys({ ...options, keys, repeat })
      : await typeOrInsert(nativeInput, options, { text, pacing });
    record(context, 'activityKeyboard', { origin });
    return { tabId, action: keys ? 'keys' : 'text', ...receipt };
  } finally {
    opening?.close();
  }
}

function describeMouse({ action, point, end, direction, pixels, holdMs }, origin) {
  const at = `(${point.x}, ${point.y})`;
  if (action === 'drag') return `Drag from ${at} to (${end.x}, ${end.y}) on ${origin}`;
  if (action === 'scroll') return `Scroll ${direction} ${pixels} px at ${at} on ${origin}`;
  if (holdMs) return `Press and hold for ${holdMs} ms at ${at} on ${origin}`;
  return `${verbs[action]} at ${at} on ${origin}`;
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
  const resolve = (point) => browser.runInPage(tabId, documentId, { kind: 'coordinate-point', origin, point });
  const held = await heldPointerAction(context, scope, { input, signal, cancelSignal, resolve, onPointerHold });
  if (held) return held;
  const description = describeMouse({ ...input, pixels }, origin);
  if (!(await ask(context, { owner, tabId, origin, description, signal })))
    throw new Error('Mouse input declined or cancelled.');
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
