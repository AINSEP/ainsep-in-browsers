import { parseKeyboardKeys } from '../protocol/keyboard.js';

// Key names, US-layout characters and modifiers shared by the Chrome and Firefox keyboard adapters.
// Chrome's Input.dispatchKeyEvent modifier flags are Alt=1, Ctrl=2, Meta=4 and Shift=8. The Windows
// virtual-key codes let Chrome run each modifier's own key events.
export const modifierKeys = new Map([
  ['Control', { bit: 2, code: 'ControlLeft', keyCode: 17 }], // VK_CONTROL
  ['Alt', { bit: 1, code: 'AltLeft', keyCode: 18 }], // VK_MENU
  ['Meta', { bit: 4, code: 'MetaLeft', keyCode: 91 }], // VK_LWIN
  ['Shift', { bit: 8, code: 'ShiftLeft', keyCode: 16 }], // VK_SHIFT
]);
const firstFunctionKeyCode = 112; // VK_F1. Chrome numbers F2 to F12 consecutively after it.
const functionKeyCount = 12; // The standard F1 through F12 keys have consecutive codes.
// The US layout supplies each digit's shifted character, from 0 to 9.
const digitShifts = ')!@#$%^&*(';

/**
 * @param {string} code
 * @param {number} keyCode
 * @param {{key?: string, text?: string}} [options]
 * @returns {[string, {key: string, code: string, keyCode: number, text?: string}]}
 */
function namedKey(code, keyCode, { key = code, text } = {}) {
  return [code.toLowerCase(), { key, code, keyCode, text }];
}

// Chrome picks a key's default action, such as moving focus on Tab, from its Windows virtual-key code.
const namedKeys = new Map([
  namedKey('Backspace', 8), // VK_BACK
  namedKey('Tab', 9), // VK_TAB
  namedKey('Enter', 13, { text: '\r' }), // VK_RETURN. A typed Enter inserts a carriage return.
  namedKey('Escape', 27), // VK_ESCAPE
  namedKey('Space', 32, { key: ' ', text: ' ' }), // VK_SPACE
  namedKey('PageUp', 33), // VK_PRIOR
  namedKey('PageDown', 34), // VK_NEXT
  namedKey('End', 35), // VK_END
  namedKey('Home', 36), // VK_HOME
  namedKey('ArrowLeft', 37), // VK_LEFT
  namedKey('ArrowUp', 38), // VK_UP
  namedKey('ArrowRight', 39), // VK_RIGHT
  namedKey('ArrowDown', 40), // VK_DOWN
  namedKey('Insert', 45), // VK_INSERT
  namedKey('Delete', 46), // VK_DELETE
  ...Array.from({ length: functionKeyCount }, (_, index) => namedKey(`F${index + 1}`, firstFunctionKeyCode + index)),
]);

// US layout punctuation: base character, shifted character, key code and Windows virtual-key code.
const punctuationKeys = [
  ['-', '_', 'Minus', 189], // VK_OEM_MINUS
  ['=', '+', 'Equal', 187], // VK_OEM_PLUS
  ['[', '{', 'BracketLeft', 219], // VK_OEM_4
  [']', '}', 'BracketRight', 221], // VK_OEM_6
  ['\\', '|', 'Backslash', 220], // VK_OEM_5
  [';', ':', 'Semicolon', 186], // VK_OEM_1
  ["'", '"', 'Quote', 222], // VK_OEM_7
  [',', '<', 'Comma', 188], // VK_OEM_COMMA
  ['.', '>', 'Period', 190], // VK_OEM_PERIOD
  ['/', '?', 'Slash', 191], // VK_OEM_2
  ['`', '~', 'Backquote', 192], // VK_OEM_3
];

function characterKeys() {
  const table = new Map();
  function add([base, shifted, code, keyCode]) {
    table.set(base, { key: base, text: base, shifted, code, keyCode });
    table.set(shifted, { key: shifted, text: shifted, shifted, code, keyCode });
  }
  // Letter and digit key codes equal the character codes of the uppercase letter and the digit.
  for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
    const upper = letter.toUpperCase();
    add([letter, upper, `Key${upper}`, upper.charCodeAt(0)]);
  }
  [...'0123456789'].forEach((digit, index) => add([digit, digitShifts[index], `Digit${digit}`, digit.charCodeAt(0)]));
  punctuationKeys.forEach(add);
  return table;
}

const characters = characterKeys();

export function parseKeys(keys) {
  return parseKeyboardKeys(keys).map((press) => ({
    ...press,
    entry: characters.get(press.key) ?? namedKeys.get(press.key.toLowerCase()),
  }));
}

export function pressedKey({ entry, key, modifiers, printable }) {
  const shifted = modifiers.includes('Shift') && entry.shifted;
  const typing = printable || (key === 'Enter' && modifiers.every((name) => name === 'Shift'));
  return {
    key: shifted || entry.key,
    code: entry.code,
    keyCode: entry.keyCode,
    text: typing ? shifted || entry.text : undefined,
  };
}

export function* repeatSequence(sequence, repeat) {
  // Stream repetitions to dispatch and check focus without allocating every event up front.
  for (let index = 0; index < repeat; index++) yield* sequence;
}

// Text becomes one press per character. A control character or one outside the US layout has no key
// entry, so its step names the text to insert instead of a key press.
export function textSteps(text) {
  return [...text].map((character) => {
    const entry = characters.get(character) ?? (character === ' ' ? namedKeys.get('space') : undefined);
    if (!entry) return { insert: character };
    // Uppercase letters and shifted punctuation only produce their character while Shift is held.
    const modifiers = entry.shifted === character ? ['Shift'] : [];
    return { press: { key: character, modifiers, printable: true, entry } };
  });
}

export async function* pacedSteps(steps, pacing, signal) {
  for (const [index, step] of steps.entries()) {
    if (index > 0) await pause(pacing, signal);
    yield step;
  }
}

export function typedSummary(typed, inserted) {
  const keyed = `typed ${typed} character${typed === 1 ? '' : 's'} as key events`;
  return inserted ? `${keyed} and inserted ${inserted} that the key layout does not have` : keyed;
}

// Pacing waits between characters and gives up as soon as the call is cancelled.
/** @returns {Promise<void>} */
export function pause(milliseconds, signal) {
  signal?.throwIfAborted();
  if (!milliseconds) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finished = () => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    };
    const timer = setTimeout(finished, milliseconds);
    function cancel() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener('abort', cancel, { once: true });
  });
}
