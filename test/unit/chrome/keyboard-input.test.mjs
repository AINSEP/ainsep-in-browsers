import assert from 'node:assert/strict';
import test from 'node:test';
import { acquireDebugger } from '../../../src/chrome/debugger-lease.js';
import { insertText, pressKeys, typeText } from '../../../src/chrome/keyboard-input.js';

function fixture({ os = 'linux', onCommand = () => {}, hidden = false } = {}) {
  const events = [];
  const api = {
    runtime: { getPlatformInfo: async () => ({ os }) },
    scripting: { executeScript: async () => [{ result: hidden }] },
    debugger: {
      async attach({ tabId }) {
        events.push({ attach: tabId });
      },
      async detach({ tabId }) {
        events.push({ detach: tabId });
      },
      async sendCommand(_target, method, params) {
        events.push({ method, params });
        return onCommand(params);
      },
    },
  };
  const scope = { tabId: 7, check: async () => {} };
  return {
    api,
    events,
    keys: (args) => pressKeys(api, { ...scope, repeat: 1, ...args }),
    text: (args) => insertText(api, { ...scope, ...args }),
    typeText: (args) => typeText(api, { ...scope, ...args }),
  };
}

const keyEvents = (events) =>
  events.filter(({ method }) => method === 'Input.dispatchKeyEvent').map(({ params }) => params);
const settle = () => new Promise((resolve) => setImmediate(resolve));

function key(type, [name, code, keyCode], modifiers = 0) {
  return { type, key: name, code, windowsVirtualKeyCode: keyCode, modifiers };
}

test('a modifier chord presses the modifier around the key and releases it in order', async () => {
  const { events, keys } = fixture();
  let checks = 0;
  const receipt = await keys({ keys: 'ctrl+a Backspace', check: async () => checks++ });
  assert.deepEqual(receipt, {
    dispatched: true,
    observed: 'Chrome received the 2 key presses. Check the page for its result.',
  });
  assert.equal(checks, 3, 'check the document before input and before each press');
  assert.deepEqual(events.at(0), { attach: 7 });
  assert.deepEqual(events.at(-1), { detach: 7 });
  assert.deepEqual(keyEvents(events), [
    key('rawKeyDown', ['Control', 'ControlLeft', 17], 2),
    key('rawKeyDown', ['a', 'KeyA', 65], 2),
    key('keyUp', ['a', 'KeyA', 65], 2),
    key('keyUp', ['Control', 'ControlLeft', 17]),
    key('rawKeyDown', ['Backspace', 'Backspace', 8]),
    key('keyUp', ['Backspace', 'Backspace', 8]),
  ]);
});

test('macOS editing shortcuts carry their editor command and other chords do not', async () => {
  const { events, keys } = fixture({ os: 'mac' });
  await keys({ keys: 'cmd+shift+z META+a cmd+b' });
  const sent = keyEvents(events);
  assert.deepEqual(sent.slice(0, 6), [
    key('rawKeyDown', ['Meta', 'MetaLeft', 91], 4),
    key('rawKeyDown', ['Shift', 'ShiftLeft', 16], 12),
    { ...key('rawKeyDown', ['Z', 'KeyZ', 90], 12), commands: ['redo'] },
    key('keyUp', ['Z', 'KeyZ', 90], 12),
    key('keyUp', ['Shift', 'ShiftLeft', 16], 4),
    key('keyUp', ['Meta', 'MetaLeft', 91]),
  ]);
  assert.deepEqual(sent[7], { ...key('rawKeyDown', ['a', 'KeyA', 65], 4), commands: ['selectAll'] });
  assert.deepEqual(sent[11], key('rawKeyDown', ['b', 'KeyB', 66], 4), 'no command for an unmapped chord');
});

for (const [chord, letter, code, keyCode, modifiers, command] of [
  ['meta+a', 'a', 'KeyA', 65, 4, 'selectAll'],
  ['meta+c', 'c', 'KeyC', 67, 4, 'copy'],
  ['meta+x', 'x', 'KeyX', 88, 4, 'cut'],
  ['meta+v', 'v', 'KeyV', 86, 4, 'paste'],
  ['meta+z', 'z', 'KeyZ', 90, 4, 'undo'],
  ['meta+shift+z', 'Z', 'KeyZ', 90, 12, 'redo'],
]) {
  test(`macOS maps ${chord} to ${command} only on the matching keydown`, async () => {
    const { events, keys } = fixture({ os: 'mac' });
    await keys({ keys: chord });
    assert.deepEqual(
      keyEvents(events).filter((event) => Object.hasOwn(event, 'commands')),
      [{ ...key('rawKeyDown', [letter, code, keyCode], modifiers), commands: [command] }],
    );
  });
}

test('Linux and Windows chords never carry macOS editor commands', async () => {
  const { events, keys } = fixture({ os: 'win' });
  await keys({ keys: 'meta+a' });
  assert.equal(
    keyEvents(events).some((event) => event.commands),
    false,
  );
});

test('printable keys type their text, with Shift selecting the shifted character', async () => {
  const { events, keys } = fixture();
  await keys({
    keys: 'shift+a A ? Space Enter shift+Enter shift+1 + ctrl++ alt+x F5 Esc shift+Tab option+command+Delete',
  });
  const presses = keyEvents(events)
    .filter(({ type, key: name }) => type !== 'keyUp' && !['Shift', 'Control', 'Alt', 'Meta'].includes(name))
    .map(({ type, key: name, code, windowsVirtualKeyCode, modifiers, text }) => [
      type,
      name,
      code,
      windowsVirtualKeyCode,
      modifiers,
      text,
    ]);
  assert.deepEqual(presses, [
    ['keyDown', 'A', 'KeyA', 65, 8, 'A'],
    ['keyDown', 'A', 'KeyA', 65, 0, 'A'],
    ['keyDown', '?', 'Slash', 191, 0, '?'],
    ['keyDown', ' ', 'Space', 32, 0, ' '],
    ['keyDown', 'Enter', 'Enter', 13, 0, '\r'],
    ['keyDown', 'Enter', 'Enter', 13, 8, '\r'],
    ['keyDown', '!', 'Digit1', 49, 8, '!'],
    ['keyDown', '+', 'Equal', 187, 0, '+'],
    ['rawKeyDown', '+', 'Equal', 187, 2, undefined],
    ['rawKeyDown', 'x', 'KeyX', 88, 1, undefined],
    ['rawKeyDown', 'F5', 'F5', 116, 0, undefined],
    ['rawKeyDown', 'Escape', 'Escape', 27, 0, undefined],
    ['rawKeyDown', 'Tab', 'Tab', 9, 8, undefined],
    ['rawKeyDown', 'Delete', 'Delete', 46, 5, undefined],
  ]);
  assert.ok(
    keyEvents(events)
      .filter(({ type }) => type === 'keyUp')
      .every((event) => !Object.hasOwn(event, 'text')),
    'key releases carry no text',
  );
});

test('a repeated sequence presses every key on each pass', async () => {
  const { events, keys } = fixture();
  const receipt = await keys({ keys: 'Tab', repeat: 3 });
  assert.match(receipt.observed, /received the 3 key presses/);
  assert.equal(keyEvents(events).length, 6);
  const single = fixture();
  assert.match((await single.keys({ keys: 'ArrowDown' })).observed, /received the key press\./);
});

test('each finished press is reported, so an approval given for it is spent', async () => {
  const { events, keys } = fixture();
  const sent = [];
  await keys({ keys: 'Enter', repeat: 3, pressed: () => sent.push(keyEvents(events).length) });
  assert.deepEqual(sent, [2, 4, 6]);
});

for (const token of ['ctrl+Foo', 'hyper+a', 'ctrl+', '+a', 'constructor']) {
  test(`the unsupported token ${token} is rejected before any input`, async () => {
    const { events, keys } = fixture();
    await assert.rejects(keys({ keys: `Enter ${token}` }), { message: `Unsupported key: ${token}.` });
    assert.deepEqual(events, []);
  });
}

test('a document check that fails before the first key sends nothing', async () => {
  const { events, keys } = fixture();
  let checks = 0;
  const check = async () => {
    if (checks++ > 0) throw new Error('The page changed.');
  };
  await assert.rejects(keys({ keys: 'ctrl+a', check }), { message: 'The page changed.' });
  assert.deepEqual(events, [{ attach: 7 }, { detach: 7 }]);
});

test('a failure after input reports an unknown receipt and releases every held key', async () => {
  const { events, keys } = fixture({
    onCommand({ type, code }) {
      if (code === 'KeyA' || type === 'keyUp') throw new Error('Chrome refused the event.');
    },
  });
  assert.deepEqual(await keys({ keys: 'ctrl+a Enter' }), {
    dispatched: 'unknown',
    error: 'Chrome refused the event.',
    completedPresses: 0,
    observed: 'Chrome may have received part of the key sequence. Inspect the page before retrying.',
  });
  assert.deepEqual(keyEvents(events), [
    key('rawKeyDown', ['Control', 'ControlLeft', 17], 2),
    key('rawKeyDown', ['a', 'KeyA', 65], 2),
    key('keyUp', ['a', 'KeyA', 65]),
    key('keyUp', ['Control', 'ControlLeft', 17]),
  ]);
  assert.deepEqual(events.at(-1), { detach: 7 });
});

test('a modifier that moves focus is released without sending the printable key', async () => {
  const { events, keys } = fixture();
  const verify = async ({ printable }) => {
    if (printable && keyEvents(events).some(({ code }) => code === 'ShiftLeft')) {
      throw new Error('Complete this sensitive action manually.');
    }
  };
  const { dispatched, completedPresses, error } = await keys({ keys: 'shift+a', verify });
  assert.deepEqual(
    { dispatched, completedPresses, error },
    {
      dispatched: 'unknown',
      completedPresses: 0,
      error: 'Complete this sensitive action manually.',
    },
  );
  assert.deepEqual(keyEvents(events), [
    key('rawKeyDown', ['Shift', 'ShiftLeft', 16], 8),
    key('keyUp', ['Shift', 'ShiftLeft', 16]),
  ]);
});

test('cancelling while Chrome owes a reply releases held modifiers before detaching', { timeout: 3_000 }, async () => {
  const abort = new AbortController();
  const pressed = Promise.withResolvers();
  const command = Promise.withResolvers();
  const { events, keys } = fixture({
    onCommand({ type }) {
      if (type === 'keyUp') return;
      pressed.resolve();
      return command.promise;
    },
  });
  const result = keys({ keys: 'shift+Tab', signal: abort.signal });
  await pressed.promise;
  abort.abort(new Error('Stopped.'));
  await settle();
  command.resolve();
  assert.equal((await result).dispatched, 'unknown');
  assert.deepEqual(keyEvents(events), [
    key('rawKeyDown', ['Shift', 'ShiftLeft', 16], 8),
    key('keyUp', ['Shift', 'ShiftLeft', 16]),
  ]);
  assert.deepEqual(events.at(-1), { detach: 7 });
});

test('a dialog opened by a key queues the receipt and releases held keys', { timeout: 3_000 }, async () => {
  const opening = Promise.withResolvers();
  const command = Promise.withResolvers();
  const { api, events, keys } = fixture({
    hidden: true,
    onCommand({ type, code }) {
      if (type !== 'rawKeyDown' || code !== 'Tab') return;
      opening.resolve();
      return command.promise;
    },
  });
  const watch = await acquireDebugger(api, { tabId: 7, kind: 'watch' });
  const expected = [
    key('rawKeyDown', ['Shift', 'ShiftLeft', 16], 8),
    key('rawKeyDown', ['Tab', 'Tab', 9], 8),
    key('keyUp', ['Tab', 'Tab', 9]),
    key('keyUp', ['Shift', 'ShiftLeft', 16]),
  ];
  try {
    const receipt = await keys({ keys: 'shift+Tab Enter', opening: { result: opening.promise, close() {} } });
    assert.deepEqual(receipt, {
      dispatched: 'queued',
      requiresDialog: true,
      observed: 'A JavaScript dialog opened during keyboard input. Handle it before continuing.',
    });
    assert.deepEqual(keyEvents(events), expected);
    assert.deepEqual(events.slice(-2), [
      { method: 'Input.dispatchKeyEvent', params: expected.at(-1) },
      { method: 'Emulation.setFocusEmulationEnabled', params: { enabled: false } },
    ]);
    watch.check();
    command.resolve();
    await settle();
    assert.deepEqual(keyEvents(events), expected, 'a late reply sends no further keys');
  } finally {
    await watch.close();
  }
});

test('a dialog before the first key rejects without input', { timeout: 3_000 }, async () => {
  const opening = Promise.withResolvers();
  const { events, keys } = fixture();
  let checks = 0;
  const check = () => {
    if (checks++ === 0) return undefined;
    opening.resolve();
    return new Promise(() => {});
  };
  await assert.rejects(keys({ keys: 'Enter', check, opening: { result: opening.promise, close() {} } }), {
    message: 'A JavaScript dialog opened before the key was sent. Handle it before continuing.',
  });
  assert.deepEqual(events, [{ attach: 7 }, { detach: 7 }]);
});

test('typed text is inserted at the focus in one command', async () => {
  const { events, text } = fixture();
  assert.deepEqual(await text({ text: 'Hello, world' }), {
    dispatched: true,
    observed: 'Chrome acknowledged the text insertion request. Check the page to confirm the text arrived.',
  });
  assert.deepEqual(events, [
    { attach: 7 },
    { method: 'Input.insertText', params: { text: 'Hello, world' } },
    { detach: 7 },
  ]);
});

test('the text driver checks editable focus again after attaching', async () => {
  const { events, text } = fixture();
  const verify = async () => {
    throw new Error('Focus a writable text field before inserting text.');
  };
  await assert.rejects(text({ text: 'note', verify }), {
    message: 'Focus a writable text field before inserting text.',
  });
  assert.deepEqual(events, [{ attach: 7 }, { detach: 7 }]);
});

test('a dialog opened by typed text queues the receipt', { timeout: 3_000 }, async () => {
  const opening = Promise.withResolvers();
  const { text } = fixture({
    onCommand() {
      opening.resolve();
      return new Promise(() => {});
    },
  });
  assert.deepEqual(await text({ text: 'x', opening: { result: opening.promise, close() {} } }), {
    dispatched: 'queued',
    requiresDialog: true,
    observed: 'A JavaScript dialog opened during text input. Handle it before continuing.',
  });
});

test('a dialog before typed text rejects without input', { timeout: 3_000 }, async () => {
  const opening = Promise.withResolvers();
  const { events, text } = fixture();
  let checks = 0;
  const check = () => {
    if (checks++ === 0) return undefined;
    opening.resolve();
    return new Promise(() => {});
  };
  await assert.rejects(text({ text: 'x', check, opening: { result: opening.promise, close() {} } }), {
    message: 'A JavaScript dialog opened before the text was sent. Handle it before continuing.',
  });
  assert.deepEqual(events, [{ attach: 7 }, { detach: 7 }]);
});

const pressOutcomes = (events) =>
  keyEvents(events).map(({ type, key: name, code, windowsVirtualKeyCode, modifiers, text }) => [
    type,
    name,
    code,
    windowsVirtualKeyCode,
    modifiers,
    text,
  ]);

test('paced text types each character as its own key event', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { events, typeText } = fixture();
  const typed = typeText({ text: 'a?', pacing: 10 });
  await settle();
  assert.deepEqual(pressOutcomes(events), [
    ['keyDown', 'a', 'KeyA', 65, 0, 'a'],
    ['keyUp', 'a', 'KeyA', 65, 0, undefined],
  ]);
  t.mock.timers.tick(10);
  const receipt = await typed;
  assert.deepEqual(pressOutcomes(events).slice(2), [
    ['rawKeyDown', 'Shift', 'ShiftLeft', 16, 8, undefined],
    ['keyDown', '?', 'Slash', 191, 8, '?'],
    ['keyUp', '?', 'Slash', 191, 8, undefined],
    ['keyUp', 'Shift', 'ShiftLeft', 16, 0, undefined],
  ]);
  assert.deepEqual(receipt, {
    dispatched: true,
    typedCharacters: 2,
    insertedCharacters: 0,
    observed: 'Chrome acknowledged the keyboard commands. Check the page to confirm the text arrived.',
  });
});

test('characters without a key layout are inserted at the caret instead', async () => {
  const { events, typeText } = fixture();
  const receipt = await typeText({ text: 'aé', pacing: 0 });
  assert.equal(receipt.typedCharacters, 1);
  assert.equal(receipt.insertedCharacters, 1);
  assert.deepEqual(
    events.filter(({ method }) => method === 'Input.insertText'),
    [{ method: 'Input.insertText', params: { text: 'é' } }],
  );
  assert.equal(keyEvents(events).length, 2, 'only the layout character sends key events');
});

test('paced text rechecks focus before each character and reports a partial result', async () => {
  const { typeText } = fixture();
  const checked = [];
  const verify = async ({ key }) => {
    checked.push(key);
    if (key === 'b') throw new Error('Complete this sensitive action manually.');
  };
  assert.deepEqual(await typeText({ text: 'ab', pacing: 0, verify }), {
    dispatched: 'unknown',
    error: 'Complete this sensitive action manually.',
    completedCharacters: 1,
    observed: 'Chrome may have received part of the typed text. Inspect the page before retrying.',
  });
  assert.deepEqual(checked, ['a', 'b']);
  await assert.rejects(
    typeText({
      text: 'x',
      verify: async () => {
        throw new Error('Focus a writable text field before inserting text.');
      },
    }),
    /Focus a writable text field/,
  );
});

test('a Shift handler that moves focus to a sensitive field stops the shifted character', async () => {
  let focus = 'text';
  const { events, typeText } = fixture({
    onCommand: ({ key: name }) => {
      if (name === 'Shift') focus = 'password';
    },
  });
  const verify = async () => {
    if (focus === 'password') throw new Error('Complete this sensitive action manually.');
  };
  const receipt = await typeText({ text: 'A', verify });
  assert.equal(receipt.dispatched, 'unknown');
  assert.equal(receipt.error, 'Complete this sensitive action manually.');
  assert.deepEqual(
    keyEvents(events).map(({ type, key: name }) => [type, name]),
    [
      ['rawKeyDown', 'Shift'],
      ['keyUp', 'Shift'],
    ],
    'the character is not sent and Shift is released',
  );
});

test('an inserted character needs a writable field, like unpaced text', async () => {
  const { events, typeText } = fixture();
  const verify = async (press) => {
    if (!press) throw new Error('Focus a writable text field before inserting text.');
  };
  const receipt = await typeText({ text: 'aé', verify });
  assert.equal(receipt.completedCharacters, 1);
  assert.equal(receipt.error, 'Focus a writable text field before inserting text.');
  assert.ok(!events.some(({ method }) => method === 'Input.insertText'));
});

test('cancelling during a pacing pause sends no further characters', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const abort = new AbortController();
  const { typeText } = fixture();
  const typed = typeText({ text: 'ab', pacing: 100, signal: abort.signal });
  await settle();
  abort.abort(new Error('Stopped.'));
  const receipt = await typed;
  assert.deepEqual(
    { dispatched: receipt.dispatched, error: receipt.error, completedCharacters: receipt.completedCharacters },
    { dispatched: 'unknown', error: 'Stopped.', completedCharacters: 1 },
  );
});
