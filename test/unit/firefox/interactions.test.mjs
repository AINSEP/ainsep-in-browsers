import assert from 'node:assert/strict';
import test from 'node:test';
import { syntheticInput } from '../../../src/core/page/synthetic-input.js';
import { createSyntheticInput } from '../../../src/firefox/interactions.js';

const tabId = 4;
const untrusted = /^Firefox dispatched synthetic (pointer|keyboard|text input|wheel) events\. The events are synthetic/;

// Each injection answers with the next scripted reply, or with a reply computed from the operation.
function fixture(replies = [{ target: { tag: 'button', label: 'Go' } }]) {
  const calls = [];
  const queue = [...replies];
  const api = {
    webNavigation: {
      getAllFrames: async () =>
        [0, 1, 7, 9].map((frameId) => ({
          frameId,
          documentId: 'doc-' + frameId,
          documentLifecycle: frameId === 0 ? 'active' : undefined,
          parentFrameId: frameId === 9 ? 7 : 0,
        })),
    },
    scripting: {
      executeScript: async ({ target, func, args }) => {
        assert.equal(func, syntheticInput, 'the fixed page function is passed by reference');
        calls.push({ target, operation: args[0] });
        const reply = queue.length > 1 ? queue.shift() : queue[0];
        return typeof reply === 'function' ? reply(args[0]) : reply === undefined ? [] : [{ result: reply }];
      },
    },
  };
  return { input: createSyntheticInput(api), calls };
}

const point = (x, y) => async () => ({ x, y, role: 'button', label: 'Go' });
const check = async () => {};

test('a pointer click reveals, resolves and dispatches in the main frame', async () => {
  const { input, calls } = fixture();
  const reveals = [];
  const start = async (reveal) => {
    reveals.push(reveal);
    return { x: 10, y: 20 };
  };
  const receipt = await input.pointer({ tabId, check, start, gesture: 'click' });
  assert.deepEqual(reveals, [true, false]);
  assert.deepEqual(calls, [
    {
      target: { tabId, documentIds: ['doc-0'] },
      operation: { kind: 'pointer', action: 'click', point: { x: 10, y: 20 }, end: undefined },
    },
  ]);
  assert.equal(receipt.dispatched, true);
  assert.equal(receipt.trusted, false);
  assert.match(receipt.observed, untrusted);
  assert.deepEqual(receipt.target, { tag: 'button', label: 'Go' });
});

const hold = { tabId, check, start: point(10, 20), gesture: 'click', holdMs: 60_000 };
const actions = (calls) => calls.map(({ target, operation }) => [target.documentIds[0], operation.action]);

test('a held click presses, waits and releases in the document that took the press', async () => {
  const { input, calls } = fixture([
    { frame: { frameId: 7, point: { x: 3, y: 4 } } },
    { target: { tag: 'button', label: 'Hold' }, emulated: [] },
    { canceled: false, emulated: [] },
  ]);
  const started = performance.now();
  const receipt = await input.pointer({ ...hold, holdMs: 40 });
  // Timers may fire a millisecond early.
  assert.ok(performance.now() - started >= 39);
  assert.deepEqual(actions(calls), [
    ['doc-0', 'press'],
    ['doc-7', 'press'],
    ['doc-7', 'release'],
  ]);
  assert.deepEqual(calls[1].operation.point, { x: 3, y: 4 });
  assert.match(receipt.observed, /^Firefox dispatched synthetic press, 40 ms hold and release events\./);
  assert.deepEqual([receipt.dispatched, receipt.trusted, receipt.canceled], [true, false, false]);
  assert.deepEqual(receipt.target, { tag: 'button', label: 'Hold' });
});

test('a held click is released when the call is cancelled', async () => {
  const cancel = new AbortController();
  const { input, calls } = fixture([
    () => {
      setTimeout(() => cancel.abort(new Error('Stopped')), 10);
      return [{ result: { target: {} } }];
    },
    { canceled: false },
  ]);
  await assert.rejects(input.pointer({ ...hold, signal: cancel.signal }), /^Error: Stopped$/);
  assert.deepEqual(actions(calls), [
    ['doc-0', 'press'],
    ['doc-0', 'release'],
  ]);
});

test('a held click ends with a receipt when its document goes away', async () => {
  const page = new AbortController();
  const { input, calls } = fixture([
    () => {
      setTimeout(() => page.abort(new Error('The page changed.')), 10);
      return [{ result: { target: {} } }];
    },
    { canceled: false },
  ]);
  const signals = { signal: page.signal, cancelSignal: new AbortController().signal };
  const left = await input.pointer({ ...hold, ...signals });
  assert.match(left.observed, /^The page changed while the button was held down/);
  assert.deepEqual([left.dispatched, left.trusted], [true, false]);
  assert.equal(calls.length, 2, 'the release is still sent');

  const gone = fixture([{ target: {} }, { error: 'No button is held down in this page.' }]);
  assert.equal((await gone.input.pointer({ ...hold, holdMs: 1 })).observed, left.observed);
});

test('a pointer without a gesture hovers and a destination drags after picture and motion checks', async () => {
  const { input, calls } = fixture();
  await input.pointer({ tabId, check, start: point(1, 2) });
  assert.equal(calls[0].operation.action, 'hover');

  const checks = [];
  let motion = 0;
  const signal = new AbortController().signal;
  await input.pointer({
    tabId,
    signal,
    check,
    start: point(3, 4),
    end: point(30, 40),
    checkMotion: async () => motion++,
    verifyPicture: async ({ captureImage }) => checks.push(await captureImage(async () => 'image')),
  });
  assert.deepEqual(checks, ['image']);
  assert.equal(motion, 1);
  assert.deepEqual(calls[1].operation, {
    kind: 'pointer',
    action: 'drag',
    point: { x: 3, y: 4 },
    end: { x: 30, y: 40 },
  });

  await input.pointer({
    tabId,
    check,
    start: point(5, 6),
    gesture: 'right',
    verifyPicture: async () => checks.push('single'),
  });
  assert.deepEqual(checks, ['image', 'single'], 'a single-point gesture checks the picture without a destination');
  assert.equal(calls[2].operation.action, 'right');
});

test('pointer input rejects unsupported gestures and points outside the viewport', async () => {
  const { input, calls } = fixture();
  await assert.rejects(
    input.pointer({ tabId, check, start: point(1, 1), gesture: 'triple' }),
    /supported click gesture/,
  );
  await assert.rejects(
    input.pointer({ tabId, check, start: point(1, 1), end: point(2, 2), gesture: 'click' }),
    /without a drag destination/,
  );
  for (const bad of [undefined, { x: -1, y: 0 }, { x: Number.NaN, y: 1 }]) {
    await assert.rejects(
      input.pointer({ tabId, check, start: async () => bad }),
      /outside the supported viewport/,
      JSON.stringify(bad),
    );
  }
  assert.equal(calls.length, 0);
});

test('pointer input checks the tab and its cancellation around every step', async () => {
  const { input, calls } = fixture();
  const controller = new AbortController();
  let checks = 0;
  const failing = async () => {
    if (++checks === 3) throw new Error('The shared page changed.');
  };
  await assert.rejects(input.pointer({ tabId, check: failing, start: point(1, 1) }), /shared page changed/);
  controller.abort(new Error('Stopped.'));
  await assert.rejects(input.pointer({ tabId, check, signal: controller.signal, start: point(1, 1) }), /Stopped/);
  assert.equal(calls.length, 0);
});

test('synthetic input follows nested frames by frame ID with their local coordinates', async () => {
  const { input, calls } = fixture([
    { frame: { frameId: 7, point: { x: 1, y: 2 } } },
    { frame: { frameId: 9, point: { x: 0, y: 1 } } },
    { target: { tag: 'a', label: 'Inner' } },
  ]);
  const receipt = await input.pointer({ tabId, check, start: point(50, 60) });
  assert.deepEqual(
    calls.map(({ target, operation }) => [target.documentIds[0], operation.point]),
    [
      ['doc-0', { x: 50, y: 60 }],
      ['doc-7', { x: 1, y: 2 }],
      ['doc-9', { x: 0, y: 1 }],
    ],
  );
  assert.deepEqual(receipt.target, { tag: 'a', label: 'Inner' });
});

test('synthetic input rejects unknown frames, nested frame cycles and failed injections', async () => {
  for (const frameId of [-1, 1.5, undefined]) {
    const { input } = fixture([{ frame: { frameId } }]);
    await assert.rejects(input.pointer({ tabId, check, start: point(1, 1) }), /could not identify the nested frame/);
  }
  const missing = fixture([{ frame: { frameId: 99 } }]);
  await assert.rejects(missing.input.pointer({ tabId, check, start: point(1, 1) }), /target frame changed/);
  const deep = fixture([{ frame: { frameId: 1 } }]);
  await assert.rejects(deep.input.pointer({ tabId, check, start: point(1, 1) }), /cycle in the nested frames/);
  assert.equal(deep.calls.length, 2, 'the adapter stops before revisiting a frame');
  const failed = fixture([{ error: 'There is no element at that point in the page.' }]);
  await assert.rejects(failed.input.pointer({ tabId, check, start: point(1, 1) }), /no element at that point/);
  const empty = fixture([undefined]);
  await assert.rejects(empty.input.pointer({ tabId, check, start: point(1, 1) }), /did not accept the synthetic input/);
  const blank = fixture([() => [{ result: null }]]);
  await assert.rejects(blank.input.pointer({ tabId, check, start: point(1, 1) }), /did not accept the synthetic input/);
});

test('a dialog opened during synthetic input returns a queued receipt and closes its watcher', async () => {
  let release;
  const { input } = fixture([() => new Promise((resolve) => (release = resolve))]);
  let closed = 0;
  const opening = { result: Promise.resolve(), close: () => closed++ };
  const receipt = await input.pointer({
    tabId,
    check,
    start: point(1, 1),
    gesture: 'click',
    dialogOpening: () => opening,
  });
  assert.deepEqual(receipt, {
    dispatched: 'queued',
    requiresDialog: true,
    trusted: false,
    observed: 'A JavaScript dialog opened during synthetic input. Handle it before continuing.',
  });
  assert.equal(closed, 1);
  release([{ result: { target: {} } }]);

  const quiet = fixture();
  const pending = { result: new Promise(() => {}), close: () => closed++ };
  const done = await quiet.input.pointer({ tabId, check, start: point(1, 1), dialogOpening: () => pending });
  assert.equal(done.dispatched, true);
  assert.equal(closed, 2);
});

test('keyboard presses parse key names and modifiers into synthetic presses', async () => {
  const { input, calls } = fixture();
  const steps = [];
  const receipt = await input.keyboard({
    tabId,
    check,
    key: 'ArrowDown',
    shift: true,
    prepare: async () => steps.push('prepare'),
    verify: async () => steps.push('verify'),
  });
  assert.deepEqual(steps, ['prepare', 'verify']);
  assert.match(receipt.observed, /synthetic keyboard events/);
  assert.deepEqual(calls[0].operation, {
    kind: 'keys',
    presses: [
      {
        key: 'ArrowDown',
        code: 'ArrowDown',
        keyCode: 40,
        text: undefined,
        ctrl: false,
        alt: false,
        shift: true,
        meta: false,
        command: false,
        modifiers: [{ key: 'Shift', code: 'ShiftLeft', keyCode: 16 }],
      },
    ],
  });

  await input.keyboard({ tabId, check, key: 'Enter', prepare: check, verify: check });
  const [enter] = calls[1].operation.presses;
  assert.deepEqual([enter.key, enter.text, enter.shift, enter.modifiers], ['Enter', '\r', false, []]);

  await input.keyboard({ tabId, frameId: 7, check, key: 'Tab', prepare: check, verify: check });
  assert.deepEqual(calls[2].target, { tabId, documentIds: ['doc-7'] }, 'keys start in the frame of the control');
});

test('key sequences repeat and mark command shortcuts, and text is inserted as one operation', async () => {
  const { input, calls } = fixture([
    ...Array(4).fill({ target: { tag: 'input', label: '' }, presses: 1, canceled: 0, emulated: ['selectAll'] }),
    { target: {}, inserted: false },
  ]);
  const keys = await input.keys({ tabId, check, keys: 'ctrl+a meta+z', repeat: 2 });
  assert.deepEqual([keys.presses, keys.canceled, keys.emulated], [4, 0, ['selectAll']]);
  const presses = calls.flatMap(({ operation }) => operation.presses);
  assert.deepEqual(
    presses.map(({ key, command, ctrl, meta, text }) => [key, command, ctrl, meta, text]),
    [
      ['a', true, true, false, undefined],
      ['z', true, false, true, undefined],
      ['a', true, true, false, undefined],
      ['z', true, false, true, undefined],
    ],
  );
  const typed = await input.insertText({ tabId, check, text: 'Hello' });
  assert.deepEqual(calls[4].operation, { kind: 'text', text: 'Hello' });
  assert.equal(typed.dispatched, false, 'a field that refuses the text reports no dispatch');
  assert.match(typed.observed, /synthetic text input events/);
  await assert.rejects(input.keys({ tabId, check, keys: 'hyper+a', repeat: 1 }), /Unsupported key/);
});

test('wheel input scrolls in CSS pixels after validating direction, distance and point', async () => {
  const { input, calls } = fixture([{ target: {}, scrolled: true }]);
  const at = { x: 10, y: 10 };
  for (const [direction, delta] of [
    ['up', { x: 0, y: -50 }],
    ['down', { x: 0, y: 50 }],
    ['left', { x: -50, y: 0 }],
    ['right', { x: 50, y: 0 }],
  ]) {
    const receipt = await input.wheel({ tabId, check, point: at, direction, pixels: 50 });
    assert.deepEqual(calls.at(-1).operation, { kind: 'pointer', action: 'wheel', point: at, delta });
    assert.match(receipt.observed, /synthetic wheel events/);
  }
  let closed = 0;
  const opening = { result: new Promise(() => {}), close: () => closed++ };
  await input.wheel({ tabId, check, point: at, direction: 'down', pixels: 1, dialogOpening: () => opening });
  assert.equal(closed, 1);
  for (const [direction, pixels] of [
    ['sideways', 10],
    ['down', 0],
    ['down', 1.5],
  ]) {
    await assert.rejects(input.wheel({ tabId, check, point: at, direction, pixels }), /supported scroll direction/);
  }
  await assert.rejects(
    input.wheel({ tabId, check, point: { x: 0, y: -1 }, direction: 'up', pixels: 5 }),
    /outside the supported viewport/,
  );
  assert.equal(calls.length, 5);
});

test('Firefox rechecks focus before each press and uses the checked document in a nested frame', async () => {
  const { input, calls } = fixture([{ frame: { frameId: 5 } }, { target: {}, canceled: 0, emulated: [] }]);
  const checked = [];
  const verify = async ({ key }, frame) => {
    checked.push([key, frame]);
    if (key === 'a') throw new Error('Complete this sensitive action manually.');
    return `document-${frame}`;
  };
  assert.deepEqual(await input.keys({ tabId, check, keys: 'Tab a', repeat: 1, verify }), {
    dispatched: 'unknown',
    trusted: false,
    completedPresses: 1,
    error: 'Complete this sensitive action manually.',
  });
  assert.deepEqual(checked, [
    ['Tab', 0],
    ['Tab', 5],
    ['a', 0],
  ]);
  assert.deepEqual(
    calls.map(({ target }) => target),
    [
      { tabId, documentIds: ['document-0'] },
      { tabId, documentIds: ['document-5'] },
    ],
  );
  await assert.rejects(input.keys({ tabId, check, keys: 'a', repeat: 1, verify }), /sensitive action/);
  await assert.rejects(
    input.insertText({
      tabId,
      check,
      text: 'a',
      verify: async () => {
        throw new Error('sensitive action');
      },
    }),
    /sensitive action/,
  );
});

test('paced text sends one synthetic step per character with a delay between them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { input, calls } = fixture([
    { target: { tag: 'input', label: '' }, presses: 1, canceled: 0, emulated: ['insertText'] },
    { target: { tag: 'input', label: '' }, inserted: true, emulated: ['insertText'] },
  ]);
  const typing = input.typeText({ tabId, check, text: 'aé', pacing: 20 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, 'the second character waits for the pacing delay');
  t.mock.timers.tick(20);
  const receipt = await typing;
  assert.deepEqual(
    {
      target: receipt.target,
      dispatched: receipt.dispatched,
      trusted: receipt.trusted,
      typedCharacters: receipt.typedCharacters,
      insertedCharacters: receipt.insertedCharacters,
      canceled: receipt.canceled,
      emulated: receipt.emulated,
    },
    {
      target: { tag: 'input', label: '' },
      dispatched: true,
      trusted: false,
      typedCharacters: 1,
      insertedCharacters: 1,
      canceled: 0,
      emulated: ['insertText'],
    },
  );
  assert.match(
    receipt.observed,
    /^Firefox typed 1 character as key events and inserted 1 that the key layout does not have\. The events are synthetic/,
  );
  assert.equal(calls[0].operation.kind, 'keys');
  assert.equal(calls[0].operation.presses[0].key, 'a');
  assert.deepEqual(calls[1].operation, { kind: 'text', text: 'é' });
});

test('paced text rechecks focus before each character and stops at a sensitive one', async () => {
  const { input } = fixture([
    { presses: 1, canceled: 0, emulated: [] },
    { presses: 1, canceled: 0, emulated: [] },
  ]);
  const checked = [];
  const verify = async ({ key }) => {
    checked.push(key);
    if (key === 'b') throw new Error('Complete this sensitive action manually.');
  };
  const receipt = await input.typeText({ tabId, check, text: 'ab', pacing: 0, verify });
  assert.equal(receipt.dispatched, 'unknown');
  assert.equal(receipt.trusted, false);
  assert.equal(receipt.completedCharacters, 1);
  assert.equal(receipt.error, 'Complete this sensitive action manually.');
  assert.match(receipt.observed, /may have received part of the typed text/);
  assert.deepEqual(checked, ['a', 'b']);
  await assert.rejects(
    input.typeText({
      tabId,
      check,
      text: 'x',
      verify: async () => {
        throw new Error('Focus a writable text field before inserting text.');
      },
    }),
    /Focus a writable text field/,
  );
});

test('paced text checks cancellation before each character even without a delay', async () => {
  const { input, calls } = fixture([
    { presses: 1, canceled: 0, emulated: [] },
    { presses: 1, canceled: 0, emulated: [] },
  ]);
  const controller = new AbortController();
  let checks = 0;
  const check = async () => {
    if (++checks === 2) controller.abort(new Error('Stopped.'));
  };
  const receipt = await input.typeText({ tabId, check, signal: controller.signal, text: 'ab', pacing: 0 });
  assert.deepEqual(
    { dispatched: receipt.dispatched, completedCharacters: receipt.completedCharacters, error: receipt.error },
    { dispatched: 'unknown', completedCharacters: 1, error: 'Stopped.' },
  );
  assert.equal(calls.length, 1, 'the cancelled call types no further characters');
  await assert.rejects(
    input.typeText({ tabId, check, signal: controller.signal, text: 'a', pacing: 0 }),
    /Stopped/,
    'an already cancelled call types nothing',
  );
  assert.equal(calls.length, 1);
});

test('typed uppercase and shifted punctuation hold Shift in the synthetic press', async () => {
  const { input, calls } = fixture([
    { presses: 1, canceled: 0, emulated: [] },
    { presses: 1, canceled: 0, emulated: [] },
  ]);
  await input.typeText({ tabId, check, text: 'A!', pacing: 0 });
  assert.deepEqual(
    calls.map(({ operation }) => {
      const [press] = operation.presses;
      return [press.key, press.shift, press.modifiers.map(({ key }) => key)];
    }),
    [
      ['A', true, ['Shift']],
      ['!', true, ['Shift']],
    ],
  );
});

test('paced text reports refused insertions and mid-sequence platform failures', async () => {
  const refused = fixture([{ target: {}, inserted: false, emulated: [] }]);
  const receipt = await refused.input.typeText({ tabId, check, text: 'é' });
  assert.equal(receipt.dispatched, false, 'nothing reached the page');
  assert.equal(receipt.insertedCharacters, 0);
  assert.equal(receipt.typedCharacters, 0);

  const failing = fixture([
    { presses: 1, canceled: 0, emulated: [] },
    () => {
      throw new Error('The page did not accept the synthetic input.');
    },
  ]);
  const partial = await failing.input.typeText({ tabId, check, text: 'ab', pacing: 0 });
  assert.equal(partial.dispatched, 'unknown');
  assert.equal(partial.completedCharacters, 1);
  assert.equal(partial.error, 'The page did not accept the synthetic input.');

  const inserted = fixture([
    { inserted: true, emulated: [] },
    () => {
      throw new Error('The page did not accept the synthetic input.');
    },
  ]);
  const partialInsert = await inserted.input.typeText({ tabId, check, text: 'éa', pacing: 0 });
  assert.equal(partialInsert.dispatched, 'unknown');
  assert.equal(partialInsert.completedCharacters, 1);
});

test('a dialog opened while typing returns a queued receipt', async () => {
  const { input } = fixture([() => new Promise(() => {})]);
  const opening = { result: Promise.resolve(), close() {} };
  const receipt = await input.typeText({ tabId, check, text: 'a', opening });
  assert.deepEqual(receipt, {
    dispatched: 'queued',
    requiresDialog: true,
    trusted: false,
    observed: 'A JavaScript dialog opened during synthetic input. Handle it before continuing.',
  });
});

test('a separate Firefox press routes movement and release to the pinned frame', async () => {
  const child = { frame: { frameId: 7, point: { x: 3, y: 4 } } };
  const { input, calls } = fixture([child, {}, child, {}, child, { canceled: false }]);
  const call = new AbortController();
  const lifetime = new AbortController().signal;
  const pressId = 'press';
  const start = { tabId, point: { x: 10, y: 20 }, check, button: 'right', modifiers: ['meta'], pressId, lifetime };
  const held = await input.beginPointer({ ...start, signal: call.signal });
  call.abort();
  assert.equal(held.receipt.trusted, false);
  const position = { point: { x: 15, y: 25 }, modifiers: [] };
  const options = { check, signal: lifetime, position };
  assert.equal((await held.move(options)).dispatched, true);
  assert.equal((await held.release(options)).canceled, false);
  await held.close();
  assert.deepEqual(actions(calls), [
    ['doc-0', 'press'],
    ['doc-7', 'press'],
    ['doc-0', 'move'],
    ['doc-7', 'move'],
    ['doc-0', 'release'],
    ['doc-7', 'release'],
  ]);
  assert.deepEqual(calls[1].operation.modifiers, ['meta']);
  assert.deepEqual(calls[5].operation.modifiers, []);
  assert.ok(calls.every(({ operation }) => operation.pressId === pressId));
});

test('a Firefox press tries one release after racing close calls or a refused startup', async () => {
  const signal = new AbortController().signal;
  const start = { tabId, point: { x: 10, y: 20 }, check, pressId: 'press', signal, lifetime: signal };
  const gone = { error: 'Document missing.' };
  const opened = fixture([{}, gone]);
  const held = await opened.input.beginPointer(start);
  await Promise.all([held.close(), held.close()]);
  assert.deepEqual(actions(opened.calls), [
    ['doc-0', 'press'],
    ['doc-0', 'release'],
  ]);
  assert.equal(opened.calls[1].operation.cleanup, true);
  const failed = fixture([gone, gone]);
  await assert.rejects(failed.input.beginPointer(start), { message: gone.error });
  assert.deepEqual(actions(failed.calls), [
    ['doc-0', 'press'],
    ['doc-0', 'release'],
  ]);
});

test('Firefox Enter checks and uses the selected document, preserving a refusal or uncertain delivery', async () => {
  const signal = new AbortController().signal;
  const ref = 'fixture:1';
  let verified = 0;
  const request = {
    tabId,
    documentId: 'doc-7',
    ref,
    signal,
    verify: async () => {
      verified++;
    },
  };
  const ready = fixture([{}]);
  const success = await ready.input.enterTarget({ ...request, enterToken: 'proof' });
  assert.equal(verified, 1);
  assert.equal(success.dispatched, true);
  assert.equal(ready.calls[0].target.documentIds[0], 'doc-7');
  assert.equal(ready.calls[0].operation.ref, ref);
  assert.equal(ready.calls[0].operation.enterToken, 'proof');
  assert.equal(ready.calls[0].operation.presses[0].key, 'Enter');
  const refused = fixture([{ error: 'Ref was replaced.' }]);
  await assert.rejects(refused.input.enterTarget(request), { name: 'PageOperationError' });
  const disappeared = fixture([
    () => {
      throw new Error('Document left after key dispatch.');
    },
  ]);
  const uncertain = await disappeared.input.enterTarget(request);
  assert.deepEqual(uncertain, { dispatched: 'unknown', trusted: false, error: 'Document left after key dispatch.' });
  const cancel = new AbortController();
  const interrupted = fixture([
    () => {
      cancel.abort(new Error('Cancelled during entry'));
      return new Promise(() => {});
    },
  ]);
  assert.equal((await interrupted.input.enterTarget({ ...request, signal: cancel.signal })).dispatched, 'unknown');
});

test('Firefox forwards coordinate modifiers and does not release a press that failed before delivery', async () => {
  const { input, calls } = fixture();
  const targetRef = 'fixture:1';
  await input.pointer({ tabId, check, start: point(10, 20), gesture: 'middle', modifiers: ['alt'], targetRef });
  assert.deepEqual(calls[0].operation.modifiers, ['alt']);
  assert.equal(calls[0].operation.targetRef, targetRef);
  const lifetime = new AbortController().signal;
  let checks = 0;
  const checkPress = async () => {
    if (++checks === 2) throw new Error('Point changed before dispatch.');
  };
  await assert.rejects(
    input.beginPointer({ tabId, point: { x: 10, y: 20 }, lifetime, check: checkPress }),
    /before dispatch/u,
  );
  assert.equal(calls.length, 1);
});

test('a dialog interrupted Firefox release still schedules exactly one cleanup', async () => {
  const lifetime = new AbortController().signal;
  const opened = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const { input, calls } = fixture([
    {},
    () => {
      opened.resolve();
      return pending.promise;
    },
    {},
  ]);
  const held = await input.beginPointer({ tabId, point: { x: 1, y: 2 }, lifetime, check, pressId: 'held' });
  const signal = new AbortController().signal;
  const action = await held.release({
    signal,
    check,
    position: { point: { x: 1, y: 2 } },
    dialogOpening: () => ({ result: opened.promise, close() {} }),
  });
  assert.equal(action.dispatched, 'queued');
  await held.close();
  assert.equal(calls.filter(({ operation }) => operation.cleanup).length, 1);
  pending.resolve([{ result: {} }]);
});
