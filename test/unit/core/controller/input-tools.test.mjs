import assert from 'node:assert/strict';
import test from 'node:test';
import { assertNoPointerHold, heldPointerAction } from '../../../../src/core/controller/pointer-session.js';
import { createInteractionDriver } from '../../../../src/chrome/interactions.js';
import { controllerFixture, origin, tabId } from './fixture.mjs';

const point = { x: 120, y: 340 };
const end = { x: 200, y: 360 };
const manual = 'Complete this sensitive action manually.';

function quietDialogs(t) {
  const close = t.mock.fn();
  const opening = { close, result: new Promise(() => {}) };
  return { close, opening, dialogs: { opening: () => opening, observed: () => undefined } };
}

test('keyboard input requires both keyboard port members', async (t) => {
  for (const nativeInput of [undefined, { keys: async () => ({}) }]) {
    const { call } = await controllerFixture(t, { nativeInput });
    await assert.rejects(call('browser_keyboard', { keys: 'Enter' }), {
      message: 'Keyboard input is unavailable in this browser.',
    });
  }
});

test('approved key presses reach the driver with their repeat count and the dialog watcher', async (t) => {
  const keys = t.mock.fn(async () => ({ dispatched: true, observed: 'Fixture keys.' }));
  const insertText = t.mock.fn();
  const { close, opening, dialogs } = quietDialogs(t);
  const { call, approve } = await controllerFixture(t, { nativeInput: { keys, insertText }, dialogs });
  const pressed = call('browser_keyboard', { keys: ' ctrl+a Backspace ', repeat: 3 });
  const review = await approve();
  assert.equal(review.description, `Press ctrl+a Backspace ×3 on ${origin}`);
  assert.deepEqual(await pressed, { tabId, action: 'keys', dispatched: true, observed: 'Fixture keys.' });
  const [
    {
      arguments: [args],
    },
  ] = keys.mock.calls;
  assert.equal(args.keys, ' ctrl+a Backspace ');
  assert.equal(args.repeat, 3);
  assert.equal(args.opening, opening);
  assert.equal(typeof args.check, 'function');
  assert.equal(args.signal.aborted, false);
  assert.equal(close.mock.callCount(), 1, 'close the dialog watcher');
  assert.equal(insertText.mock.callCount(), 0);

  const once = call('browser_keyboard', { keys: 'Enter' });
  assert.equal((await approve()).description, `Press Enter on ${origin}`, 'omit a single repeat');
  await once;
  assert.equal(keys.mock.calls[1].arguments[0].repeat, 1, 'default to one pass');
});

test('typed text is previewed and inserted without a dialog watcher when dialogs are unavailable', async (t) => {
  const keys = t.mock.fn();
  const insertText = t.mock.fn(async () => ({ dispatched: true }));
  const { call, approve } = await controllerFixture(t, { nativeInput: { keys, insertText } });
  const long = `${'a'.repeat(79)}😀${'b'.repeat(20)}`;
  const typed = call('browser_keyboard', { text: long });
  assert.equal(
    (await approve()).description,
    `Type 100 characters into the focused element on ${origin}: “${'a'.repeat(79)}😀…”`,
  );
  assert.deepEqual(await typed, { tabId, action: 'text', dispatched: true });
  const [args] = insertText.mock.calls[0].arguments;
  assert.equal(args.text, long);
  assert.equal(args.opening, undefined);

  const short = call('browser_keyboard', { text: 'x' });
  assert.equal((await approve()).description, `Type 1 character into the focused element on ${origin}: “x”`);
  await short;
  assert.equal(keys.mock.callCount(), 0);
});

test('declined keyboard input sends nothing', async (t) => {
  const keys = t.mock.fn();
  const { call, approve } = await controllerFixture(t, { nativeInput: { keys, insertText: t.mock.fn() } });
  const declined = assert.rejects(call('browser_keyboard', { keys: 'Tab' }), {
    message: 'Keyboard input declined or cancelled.',
  });
  await approve(false);
  await declined;
  assert.equal(keys.mock.callCount(), 0);
});

test('sensitive focus blocks text and printable presses but allows navigation and chords', async (t) => {
  const keys = t.mock.fn(async () => ({}));
  const insertText = t.mock.fn();
  const runInPage = t.mock.fn(async () => ({ sensitive: true, editable: true }));
  const { call, approve, root } = await controllerFixture(t, {
    nativeInput: { keys, insertText },
    browser: { runInPage },
  });
  for (const input of [{ text: 'note' }, { keys: 'shift+x' }, { keys: 'Space' }]) {
    const result = assert.rejects(call('browser_keyboard', input), { message: manual });
    await approve();
    await result;
  }
  assert.equal(keys.mock.callCount(), 0);
  assert.equal(insertText.mock.callCount(), 0);
  assert.deepEqual(
    runInPage.mock.calls.map(({ arguments: args }) => args),
    Array.from({ length: 3 }, () => [tabId, root.documentId, { kind: 'focus-sensitive', origin }]),
  );

  for (const key of [
    'Tab',
    'Enter',
    'ArrowRight',
    'Backspace',
    'Delete',
    'Escape',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'F8',
    'ctrl+x',
    'alt+x',
    'meta+x',
  ]) {
    const result = call('browser_keyboard', { keys: key });
    await approve();
    await result;
  }
  assert.equal(keys.mock.callCount(), 14);
  assert.equal(runInPage.mock.callCount(), 4);
  assert.deepEqual(runInPage.mock.calls.at(-1).arguments, [
    tabId,
    root.documentId,
    { kind: 'focus-sensitive', origin, key: 'Enter' },
  ]);
});

test('typing without an editable focus and Enter on a guarded form fail before sending input', async (t) => {
  const keys = t.mock.fn();
  const insertText = t.mock.fn();
  const browser = {
    async runInPage(_id, _documentId, operation) {
      if (operation.key === 'Enter') throw new Error('Submit this form manually.');
      return { sensitive: false, editable: false };
    },
  };
  const { call, approve } = await controllerFixture(t, { nativeInput: { keys, insertText }, browser });
  for (const [input, message] of [
    [{ text: 'note' }, 'Focus a writable text field before inserting text.'],
    [{ keys: 'ctrl+Enter' }, 'Submit this form manually.'],
  ]) {
    const result = assert.rejects(call('browser_keyboard', input), { message });
    await approve();
    await result;
  }
  assert.equal(keys.mock.callCount(), 0);
  assert.equal(insertText.mock.callCount(), 0);
});

test('a Tab that moves focus to a sensitive field stops the next printable key', async (t) => {
  const sent = [];
  const nativeInput = createInteractionDriver({
    runtime: { getPlatformInfo: async () => ({ os: 'linux' }) },
    debugger: {
      async attach() {},
      async detach() {},
      async sendCommand(_target, _method, { key }) {
        sent.push(key);
      },
    },
  });
  const browser = { runInPage: async () => ({ sensitive: sent.includes('Tab'), editable: true }) };
  const { call, approve } = await controllerFixture(t, { nativeInput, browser });
  const result = call('browser_keyboard', { keys: 'Tab x' });
  await approve();
  const { dispatched, completedPresses, error } = await result;
  assert.deepEqual(
    { dispatched, completedPresses, error },
    { dispatched: 'unknown', completedPresses: 1, error: manual },
  );
  assert.deepEqual(sent, ['Tab', 'Tab']);
});

test('coordinate mouse input requires the matching port member', async (t) => {
  for (const [nativeInput, action] of [
    [undefined, 'click'],
    [undefined, 'scroll'],
    [{ pointer: async () => ({}) }, 'scroll'],
    [{ wheel: async () => ({}) }, 'hover'],
  ]) {
    const { call } = await controllerFixture(t, { nativeInput });
    const args = { action, point, ...(action === 'scroll' && { direction: 'down' }) };
    await assert.rejects(call('browser_mouse', args), {
      message: 'Coordinate pointer input is unavailable in this browser.',
    });
  }
});

for (const [action, verb, gesture] of [
  ['click', 'Click', 'click'],
  ['double', 'Double-click', 'double'],
  ['right', 'Right-click', 'right'],
  ['hover', 'Hover', undefined],
]) {
  test(`an approved ${action} sends the coordinate to the native pointer`, async (t) => {
    const pointer = t.mock.fn(async (args) => ({ dispatched: true, start: await args.start() }));
    const { dialogs } = quietDialogs(t);
    const { call, approve } = await controllerFixture(t, { nativeInput: { pointer }, dialogs });
    const result = call('browser_mouse', { action, point });
    assert.equal((await approve()).description, `${verb} at (120, 340) on ${origin}`);
    assert.deepEqual(await result, { tabId, action, dispatched: true, start: point });
    const [args] = pointer.mock.calls[0].arguments;
    assert.equal(args.gesture, gesture);
    assert.equal(args.end, undefined);
    assert.equal(args.cancelSignal.aborted, false);
    assert.equal(typeof args.dialogOpening, 'function');
  });
}

test('a coordinate click can keep the button down', async (t) => {
  const pointer = t.mock.fn(async () => ({ dispatched: true }));
  const { call, approve } = await controllerFixture(t, { nativeInput: { pointer } });
  const result = call('browser_mouse', { action: 'click', point, holdMs: 1500 });
  assert.equal((await approve()).description, `Press and hold for 1500 ms at (120, 340) on ${origin}`);
  assert.equal((await result).dispatched, true);
  const [{ gesture, holdMs }] = pointer.mock.calls[0].arguments;
  assert.deepEqual([gesture, holdMs], ['click', 1500]);
});

test('an approved drag resolves both coordinates', async (t) => {
  const pointer = t.mock.fn(async (args) => ({ from: await args.start(), to: await args.end() }));
  const { call, approve } = await controllerFixture(t, { nativeInput: { pointer } });
  const result = call('browser_mouse', { action: 'drag', point, end });
  assert.equal((await approve()).description, `Drag from (120, 340) to (200, 360) on ${origin}`);
  assert.deepEqual(await result, { tabId, action: 'drag', from: point, to: end });
  const [args] = pointer.mock.calls[0].arguments;
  assert.equal(args.gesture, undefined);
  assert.equal(args.dialogOpening, undefined, 'no watcher without a dialog port');
});

test('an approved scroll sends the wheel distance, defaulting to 300 pixels', async (t) => {
  const wheel = t.mock.fn(async ({ check }) => {
    await check();
    return { dispatched: true };
  });
  const { call, approve } = await controllerFixture(t, { nativeInput: { wheel } });
  const scrolled = call('browser_mouse', { action: 'scroll', point, direction: 'down' });
  assert.equal((await approve()).description, `Scroll down 300 px at (120, 340) on ${origin}`);
  assert.deepEqual(await scrolled, { tabId, action: 'scroll', dispatched: true });
  const [args] = wheel.mock.calls[0].arguments;
  assert.deepEqual([args.point, args.direction, args.pixels], [point, 'down', 300]);

  const left = call('browser_mouse', { action: 'scroll', point, direction: 'left', pixels: 40 });
  assert.equal((await approve()).description, `Scroll left 40 px at (120, 340) on ${origin}`);
  await left;
  assert.equal(wheel.mock.calls[1].arguments[0].pixels, 40);
});

test('guarded pointer targets prevent dispatch for clicks, scrolls and drag destinations', async (t) => {
  const pointer = t.mock.fn();
  const wheel = t.mock.fn();
  const runInPage = t.mock.fn(async (_id, _documentId, operation) => {
    if (operation.point === end) throw new Error(manual);
    return operation.point;
  });
  const { call, approve, root } = await controllerFixture(t, {
    nativeInput: { pointer, wheel },
    browser: { runInPage },
  });
  for (const input of [
    { action: 'click', point: end },
    { action: 'scroll', point: end, direction: 'down' },
    { action: 'drag', point, end },
  ]) {
    const result = assert.rejects(call('browser_mouse', input), { message: manual });
    await approve();
    await result;
  }
  assert.equal(pointer.mock.callCount(), 0);
  assert.equal(wheel.mock.callCount(), 0);
  assert.deepEqual(
    runInPage.mock.calls.map(({ arguments: args }) => args),
    [end, end, point, end].map((target) => [
      tabId,
      root.documentId,
      { kind: 'coordinate-point', origin, point: target },
    ]),
  );
});

test('declined mouse input sends nothing', async (t) => {
  const pointer = t.mock.fn();
  const { call, approve } = await controllerFixture(t, { nativeInput: { pointer } });
  const declined = assert.rejects(call('browser_mouse', { action: 'click', point }), {
    message: 'Mouse input declined or cancelled.',
  });
  await approve(false);
  await declined;
  assert.equal(pointer.mock.callCount(), 0);
});

test('focused keyboard guards check the document identified by the browser adapter', async (t) => {
  const checks = [];
  const keys = async ({ verify }) => {
    assert.equal(await verify({ key: 'a', printable: true }, 4), 'local');
    assert.equal(await verify({ key: 'Enter' }, 5), 'data');
    await assert.rejects(verify({ key: 'Enter' }, 6), /focused document changed/);
    await assert.rejects(verify({ key: 'Enter' }, 7), /focused document changed/);
    assert.equal(await verify({ key: 'b', printable: true }, 8), 'blank');
    return { dispatched: true };
  };
  const { browser, state, root, child, call, approve } = await controllerFixture(t, {
    nativeInput: { keys, insertText: t.mock.fn() },
  });
  state.frames = [
    root,
    { ...child, frameId: 4, documentId: 'local', url: origin + '/frame' },
    { ...child, frameId: 5, documentId: 'data', url: 'data:text/plain,fixture' },
    { ...child, frameId: 6, documentId: undefined },
    { ...child, frameId: 8, documentId: 'blank', url: 'about:blank' },
  ];
  browser.runInPage = async (_tabId, documentId, operation) => {
    checks.push([documentId, operation.origin]);
    return { sensitive: false, editable: true };
  };
  const result = call('browser_keyboard', { keys: 'Tab a' });
  await approve();
  assert.equal((await result).dispatched, true);
  assert.deepEqual(checks, [
    ['local', origin],
    ['data', 'null'],
    ['blank', 'null'],
  ]);
});

test('paced text reaches the per-character driver and keeps the focus guard', async (t) => {
  const runInPage = t.mock.fn(async () => ({ sensitive: false, editable: true }));
  const typeText = t.mock.fn(async ({ verify }) => {
    await verify({ key: 'h', printable: true });
    return { dispatched: true, typedCharacters: 2 };
  });
  const insertText = t.mock.fn();
  const { call, approve, root } = await controllerFixture(t, {
    nativeInput: { keys: t.mock.fn(), insertText, typeText },
    browser: { runInPage },
  });
  const typed = call('browser_keyboard', { text: 'hi', pacing: 25 });
  assert.equal(
    (await approve()).description,
    `Type 2 characters with 25 ms between keys into the focused element on ${origin}: “hi”`,
  );
  assert.deepEqual(await typed, { tabId, action: 'text', dispatched: true, typedCharacters: 2 });
  const [args] = typeText.mock.calls[0].arguments;
  assert.equal(args.text, 'hi');
  assert.equal(args.pacing, 25);
  assert.equal(insertText.mock.callCount(), 0);
  assert.deepEqual(runInPage.mock.calls.at(-1).arguments, [
    tabId,
    root.documentId,
    { kind: 'focus-sensitive', origin },
  ]);
});

test('pacing falls back to one insertion when the browser cannot send per-character keys', async (t) => {
  const insertText = t.mock.fn(async () => ({ dispatched: true, observed: 'Fixture text.' }));
  const { call, approve } = await controllerFixture(t, { nativeInput: { keys: t.mock.fn(), insertText } });
  const typed = call('browser_keyboard', { text: 'hi', pacing: 10 });
  await approve();
  assert.deepEqual(await typed, {
    tabId,
    action: 'text',
    dispatched: true,
    observed: 'Fixture text.',
    paced: false,
  });
  assert.equal(insertText.mock.callCount(), 1);
});

test('a grant holds the press past the call and inherits the final mouse position and modifiers', async (t) => {
  const close = t.mock.fn(async () => {});
  const dispatched = { dispatched: true, trusted: true };
  const move = t.mock.fn(async ({ check }) => {
    await check();
    return dispatched;
  });
  const release = t.mock.fn(move);
  const beginPointer = t.mock.fn(async ({ check }) => {
    await check();
    return { receipt: dispatched, move, release, close };
  });
  const { call, finishReceipt, panel } = await controllerFixture(t, {
    nativeInput: { beginPointer, pointer: t.mock.fn() },
  });
  const name = 'browser_mouse';
  const pressCall = new AbortController();
  const down = await call(name, { action: 'press', button: 'middle', point, modifiers: ['shift'] }, pressCall.signal);
  assert.deepEqual(down, {
    tabId,
    action: 'press',
    button: 'middle',
    buttons: 4,
    point,
    modifiers: ['shift'],
    held: true,
    ...dispatched,
  });
  assert.equal(panel().approvals.length, 0);
  pressCall.abort();
  assert.equal(beginPointer.mock.calls[0].arguments[0].lifetime.aborted, false);
  await assert.rejects(call(name, { action: 'press', point }), /Release the held mouse button/);
  const moved = await call(name, { action: 'move', point: end });
  assert.deepEqual([moved.held, moved.point, moved.modifiers], [true, end, ['shift']]);
  const released = call(name, { action: 'release', modifiers: [] });
  await finishReceipt();
  const up = await released;
  assert.deepEqual([up.held, up.buttons, up.point, up.modifiers], [false, 0, end, []]);
  assert.equal(close.mock.callCount(), 1);
  await assert.rejects(call(name, { action: 'release' }), /No mouse button is held/);
});

test('mouse hold reports uncertain press delivery and can be detached by the native driver', async (t) => {
  const close = t.mock.fn();
  const beginPointer = t.mock.fn(async ({ check, onDispatch, onClose }) => {
    await check();
    onDispatch();
    return { receipt: { dispatched: true }, close, onClose };
  });
  const pointer = t.mock.fn(async ({ start, modifiers }) => {
    await start();
    assert.deepEqual(modifiers, ['ctrl']);
    return { dispatched: true };
  });
  const { call } = await controllerFixture(t, { nativeInput: { beginPointer, pointer } }, { reviewActions: false });
  const name = 'browser_mouse';
  await call(name, { action: 'move', point, modifiers: ['ctrl'] });
  assert.equal(pointer.mock.callCount(), 1);
  await call(name, { action: 'press', point });
  beginPointer.mock.calls[0].arguments[0].onClose();
  await assert.rejects(call(name, { action: 'release' }), /No mouse button/u);
  assert.equal(close.mock.callCount(), 1);
  const failure = new Error('Press delivery disappeared');
  beginPointer.mock.mockImplementationOnce(async () => {
    throw failure;
  });
  await assert.rejects(call(name, { action: 'press', point }), failure);
  beginPointer.mock.mockImplementationOnce(async ({ onDispatch }) => {
    onDispatch();
    throw failure;
  });
  const receipt = await call(name, { action: 'press', point });
  assert.equal(receipt.dispatched, 'unknown');
  assert.equal(receipt.held, false);
  const unsupported = await controllerFixture(t, { nativeInput: { pointer } });
  await assert.rejects(unsupported.call(name, { action: 'press', point }), /Separate mouse events/u);
});

test('one tab hold rejects intervening pointer actions and is cancelled before handoff', async (t) => {
  const close = t.mock.fn(async () => {});
  const pointer = t.mock.fn();
  const beginPointer = async () => ({ receipt: { dispatched: true }, close });
  const { call } = await controllerFixture(t, { nativeInput: { beginPointer, pointer } }, { reviewActions: false });
  await call('browser_mouse', { action: 'press', point });
  for (const [name, args] of [
    ['browser_click', { selector: '#submit' }],
    ['browser_mouse', { action: 'drag', point, end }],
  ]) {
    await assert.rejects(call(name, args), /browser_mouse action release/u);
  }
  assert.equal(pointer.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 0);
  assert.equal((await call('browser_handoff', { action: 'request', reason: 'manual' })).status, 'waiting_for_user');
  assert.equal(close.mock.callCount(), 1);
});

test('pausing a task releases the pointer hold before the task resumes', async (t) => {
  const close = t.mock.fn(async () => {});
  const beginPointer = async () => ({ receipt: { dispatched: true }, close });
  const { call, controller } = await controllerFixture(
    t,
    { nativeInput: { beginPointer, pointer: t.mock.fn() } },
    { reviewActions: false },
  );
  await call('browser_mouse', { action: 'press', point });
  const task = (action) => controller.call('owner', 'browser_handoff', { args: { action } });
  assert.deepEqual(await task('pause_task'), { paused: true });
  assert.equal(close.mock.callCount(), 1);
  await task('resume_task');
  await assert.rejects(call('browser_mouse', { action: 'release' }), /No mouse button/u);
});

test('a disappeared hold is not recreated by a release racing native cleanup', async () => {
  const signal = new AbortController().signal;
  const features = {
    disposer: () => () => {},
    start: (_name, { create }) => create(signal),
  };
  const scope = { features, tabId, origin, documentSignal: signal };
  const context = { nativeInput: { beginPointer() {} } };
  await assert.rejects(
    heldPointerAction(context, scope, { input: { action: 'release' }, signal }),
    /No mouse button is held/u,
  );
});

test('a press that loses its disposer before the receipt cannot register a batch hold', async (t) => {
  const signal = new AbortController().signal;
  const position = { point, button: 'left', modifiers: [] };
  const handle = { receipt: { dispatched: 'unknown' } };
  const features = { disposer: () => undefined, start: async () => ({ handle, position }) };
  const scope = { features, tabId, origin, documentSignal: signal };
  const context = { nativeInput: { beginPointer() {} }, now: Date.now, activity: [], onChange() {} };
  const onPointerHold = t.mock.fn();
  const result = await heldPointerAction(context, scope, {
    input: { action: 'press', tabId, point },
    signal,
    onPointerHold,
  });
  assert.equal(result.held, false);
  assert.equal(onPointerHold.mock.callCount(), 0);
});

test('an active hold blocks pointer-based uploads but allows a direct file-field write', () => {
  const developer = { features: { disposer: () => () => {} } };
  const context = { tabs: new Map([[tabId, { developer }]]) };
  for (const args of [{ chooser: true }, { drop: true }]) {
    assert.throws(
      () => assertNoPointerHold(context, 'browser_upload', { tabId, ...args }),
      /browser_mouse action release/u,
    );
  }
  assert.doesNotThrow(() => assertNoPointerHold(context, 'browser_upload', { tabId }));
});
