const modifierNames = new Map([
  ['ctrl', 'Control'],
  ['control', 'Control'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['meta', 'Meta'],
  ['cmd', 'Meta'],
  ['command', 'Meta'],
  ['shift', 'Shift'],
]);
const modifierOrder = [...new Set(modifierNames.values())];

const namedKeys = new Map(
  [
    'Backspace',
    'Tab',
    'Enter',
    'Escape',
    'Space',
    'PageUp',
    'PageDown',
    'End',
    'Home',
    'ArrowLeft',
    'ArrowUp',
    'ArrowRight',
    'ArrowDown',
    'Insert',
    'Delete',
  ].map((key) => [key.toLowerCase(), key]),
);
namedKeys.set('esc', 'Escape');

function splitToken(token) {
  if (token === '+') return { name: '+', modifiers: [] };
  // A doubled trailing plus, as in ctrl++, names the plus key after its modifiers.
  const plusKey = token.endsWith('++');
  const parts = (plusKey ? token.slice(0, -2) : token).split('+');
  return plusKey ? { name: '+', modifiers: parts } : { name: parts.pop(), modifiers: parts };
}

function canonicalKey(name) {
  // A single printable ASCII character names a key on the US keyboard layout.
  if (/^[!-~]$/u.test(name)) return name;
  const lower = name.toLowerCase();
  // Accept the standard F1 through F12 keys regardless of case.
  if (/^f(?:[1-9]|1[0-2])$/u.test(lower)) return lower.toUpperCase();
  return namedKeys.get(lower);
}

function parsePress(token) {
  const { name, modifiers } = splitToken(token);
  const key = canonicalKey(name);
  const held = modifiers.map((part) => modifierNames.get(part.toLowerCase()));
  if (!key || held.includes(undefined)) throw new Error(`Unsupported key: ${token}.`);
  // A character or Space still types with Shift held. Ctrl, Alt and Meta make chords instead.
  const printable = (key.length === 1 || key === 'Space') && held.every((modifier) => modifier === 'Shift');
  return { key, modifiers: modifierOrder.filter((modifier) => held.includes(modifier)), printable };
}

export function parseKeyboardKeys(keys) {
  // Presses are separated by any run of whitespace.
  return keys.trim().split(/\s+/u).map(parsePress);
}
