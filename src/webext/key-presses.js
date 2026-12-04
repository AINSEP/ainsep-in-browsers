// Key names, US-layout characters and modifiers shared by the Chrome and Firefox keyboard adapters.
// Chrome's Input.dispatchKeyEvent modifier flags are Alt=1, Ctrl=2, Meta=4 and Shift=8. The Windows
// virtual-key codes let Chrome run each modifier's own key events.
export const modifierKeys = new Map([
  ['Control', { bit: 2, code: 'ControlLeft', keyCode: 17 }], // VK_CONTROL
  ['Alt', { bit: 1, code: 'AltLeft', keyCode: 18 }], // VK_MENU
  ['Meta', { bit: 4, code: 'MetaLeft', keyCode: 91 }], // VK_LWIN
  ['Shift', { bit: 8, code: 'ShiftLeft', keyCode: 16 }], // VK_SHIFT
]);
const modifierNames = new Map([
  ['ctrl', 'Control'],
  ['control', 'Control'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['shift', 'Shift'],
  ['meta', 'Meta'],
  ['cmd', 'Meta'],
  ['command', 'Meta'],
]);
const commandModifiers = new Set(['Control', 'Alt', 'Meta']);
const firstFunctionKeyCode = 112; // VK_F1. Chrome numbers F2 to F12 consecutively after it.
const functionKeyCount = 12;
// The US layout supplies each digit's shifted character, from 0 to 9.
const digitShifts = ')!@#$%^&*(';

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
namedKeys.set('esc', namedKeys.get('escape'));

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

function splitToken(token) {
  if (token === '+') return { name: '+', modifiers: [] };
  // A doubled trailing plus, as in ctrl++, names the plus key after its modifiers.
  const plusKey = token.endsWith('++');
  const parts = (plusKey ? token.slice(0, -2) : token).split('+');
  return plusKey ? { name: '+', modifiers: parts } : { name: parts.pop(), modifiers: parts };
}

function parsePress(token) {
  const { name, modifiers } = splitToken(token);
  const entry = characters.get(name) ?? namedKeys.get(name.toLowerCase());
  const held = modifiers.map((part) => modifierNames.get(part.toLowerCase()));
  if (!entry || held.includes(undefined)) throw new Error(`Unsupported key: ${token}.`);
  return { entry, modifiers: [...modifierKeys.keys()].filter((modifier) => held.includes(modifier)) };
}

export function parseKeys(keys) {
  // Presses are separated by any run of whitespace.
  return keys.trim().split(/\s+/u).map(parsePress);
}

export function pressedKey({ entry, modifiers }) {
  const shifted = modifiers.includes('Shift') && entry.shifted;
  const typing = entry.text !== undefined && !modifiers.some((name) => commandModifiers.has(name));
  const key = shifted || entry.key;
  return { key, code: entry.code, keyCode: entry.keyCode, text: typing ? shifted || entry.text : undefined };
}
