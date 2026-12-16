import assert from 'node:assert/strict';
import test from 'node:test';
import { modifierKeys, parseKeys, pause, pressedKey, textSteps } from '../../../src/webext/key-presses.js';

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

test('text steps press layout characters and leave the rest for insertion', () => {
  const steps = textSteps('aA!é\n ');
  assert.deepEqual(
    steps.map(({ press, insert }) => [press.key, press.modifiers, insert]),
    [
      ['a', [], undefined],
      ['A', ['Shift'], undefined],
      ['!', ['Shift'], undefined],
      ['é', [], 'é'],
      ['\n', [], '\n'],
      [' ', [], undefined],
    ],
  );
  assert.deepEqual(pressedKey(steps[0].press), { key: 'a', code: 'KeyA', keyCode: 65, text: 'a' });
  assert.deepEqual(pressedKey(steps[1].press), { key: 'A', code: 'KeyA', keyCode: 65, text: 'A' });
  assert.deepEqual(pressedKey(steps[2].press), { key: '!', code: 'Digit1', keyCode: 49, text: '!' });
  assert.deepEqual(pressedKey(steps[5].press), { key: ' ', code: 'Space', keyCode: 32, text: ' ' });
});

test('pacing waits for its delay and stops when the call is cancelled', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = pause(30);
  t.mock.timers.tick(30);
  await idle;
  const watched = pause(30, new AbortController().signal);
  t.mock.timers.tick(30);
  await watched;
  const controller = new AbortController();
  const waiting = pause(30, controller.signal);
  t.mock.timers.tick(10);
  controller.abort(new Error('Stopped.'));
  await assert.rejects(waiting, /Stopped/);
  assert.throws(() => pause(30, controller.signal), /Stopped/, 'a cancelled call does not wait');
  await pause(0, new AbortController().signal);
});
