import { parseKeyboardKeys } from '../../protocol/keyboard.js';
import { ask } from './approvals.js';
import { cancellation, documentLifetime, pointerDialogOpening } from './native-tools.js';
import { assertNoObservedDialog, documentScope } from './scopes.js';
import { record } from './sessions.js';

// Long text is shortened in the approval card so the request stays readable.
const textPreviewLength = 80;
// One wheel scroll moves about a third of a typical viewport when the caller gives no distance.
const defaultScrollPixels = 300;
const gestures = new Set(['click', 'double', 'right']);
const verbs = { click: 'Click', double: 'Double-click', right: 'Right-click', hover: 'Hover' };

function describeKeyboard({ keys, repeat, text }, origin) {
  if (keys) return `Press ${keys.trim()}${repeat > 1 ? ` ×${repeat}` : ''} on ${origin}`;
  const characters = [...text];
  const count = `${characters.length} character${characters.length === 1 ? '' : 's'}`;
  const shown = characters.slice(0, textPreviewLength).join('');
  const preview = characters.length > textPreviewLength ? `${shown}…` : shown;
  return `Type ${count} into the focused element on ${origin}: “${preview}”`;
}

function keyboardVerifier(browser, { tabId, documentId, origin }) {
  return async function verify(press) {
    const enter = press?.key === 'Enter';
    if (press && !press.printable && !enter) return;
    const { sensitive, editable } = await browser.runInPage(tabId, documentId, {
      kind: 'focus-sensitive',
      origin,
      ...(enter && { key: 'Enter' }),
    });
    if (sensitive && (!press || press.printable)) throw new Error('Complete this sensitive action manually.');
    if (!press && editable === false) throw new Error('Focus a writable text field before inserting text.');
  };
}

export async function keyboardInput(context, owner, { input: { tabId, keys, text, repeat = 1 }, signal }) {
  const { nativeInput, browser, dialogs } = context;
  if (!nativeInput?.keys || !nativeInput.insertText) throw new Error('Keyboard input is unavailable in this browser.');
  const scope = await documentScope(context, owner, tabId);
  signal = documentLifetime(scope, signal);
  const { origin, check } = scope;
  const description = describeKeyboard({ keys, repeat, text }, origin);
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
      : await nativeInput.insertText({ ...options, text });
    record(context, `Keyboard input dispatched on ${origin}.`);
    return { tabId, action: keys ? 'keys' : 'text', ...receipt };
  } finally {
    opening?.close();
  }
}

function describeMouse({ action, point, end, direction, pixels }, origin) {
  const at = `(${point.x}, ${point.y})`;
  if (action === 'drag') return `Drag from ${at} to (${end.x}, ${end.y}) on ${origin}`;
  if (action === 'scroll') return `Scroll ${direction} ${pixels} px at ${at} on ${origin}`;
  return `${verbs[action]} at ${at} on ${origin}`;
}

function dispatchMouse(nativeInput, input, { resolve, ...options }) {
  const { action, point, end, direction, pixels } = input;
  if (action === 'scroll') {
    const check = async () => {
      await options.check();
      await resolve(point);
    };
    return nativeInput.wheel({ ...options, check, point, direction, pixels });
  }
  return nativeInput.pointer({
    ...options,
    start: () => resolve(point),
    end: end && (() => resolve(end)),
    gesture: gestures.has(action) ? action : undefined,
  });
}

export async function mouseInput(context, owner, { input, signal }) {
  const { tabId, action, pixels = defaultScrollPixels } = input;
  const { nativeInput, browser, dialogs } = context;
  if (!(action === 'scroll' ? nativeInput?.wheel : nativeInput?.pointer))
    throw new Error('Coordinate pointer input is unavailable in this browser.');
  const scope = await documentScope(context, owner, tabId);
  const cancelSignal = cancellation(signal);
  signal = documentLifetime(scope, signal);
  const { origin, documentId, check } = scope;
  const description = describeMouse({ ...input, pixels }, origin);
  if (!(await ask(context, { owner, tabId, origin, description, signal })))
    throw new Error('Mouse input declined or cancelled.');
  await check();
  signal.throwIfAborted();
  assertNoObservedDialog(dialogs, tabId);
  const resolve = (point) => browser.runInPage(tabId, documentId, { kind: 'coordinate-point', origin, point });
  await resolve(input.point);
  if (input.end) await resolve(input.end);
  signal.throwIfAborted();
  const receipt = await dispatchMouse(
    nativeInput,
    { ...input, pixels },
    { tabId, signal, cancelSignal, check, resolve, dialogOpening: pointerDialogOpening(dialogs, tabId) },
  );
  record(context, `Coordinate pointer input dispatched on ${origin}.`);
  return { tabId, action, ...receipt };
}
