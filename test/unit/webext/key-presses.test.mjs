import assert from 'node:assert/strict';
import test from 'node:test';
import { modifierKeys, parseKeys, pressedKey } from '../../../src/webext/key-presses.js';

// The Chrome keyboard adapter covers every key name. These cases pin what both browsers rely on.
test('key sequences parse names, characters and modifiers in a fixed modifier order', () => {
  const presses = parseKeys('  shift+ctrl+a   Enter ctrl++ ');
  assert.deepEqual(
    presses.map(({ modifiers }) => modifiers),
    [['Control', 'Shift'], [], ['Control']],
  );
  assert.deepEqual(pressedKey(presses[0]), { key: 'A', code: 'KeyA', keyCode: 65, text: undefined });
  assert.deepEqual(pressedKey(presses[1]), { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' });
  assert.deepEqual(pressedKey(parseKeys('shift+1')[0]), { key: '!', code: 'Digit1', keyCode: 49, text: '!' });
  assert.deepEqual(modifierKeys.get('Meta'), { bit: 4, code: 'MetaLeft', keyCode: 91 });
  assert.throws(() => parseKeys('hyper+a'), /Unsupported key: hyper\+a\./);
});
