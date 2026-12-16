import { modifierKeys, parseKeys, pause, pressedKey, repeatSequence, textSteps } from '../webext/key-presses.js';
import { withDebugger } from './debugger-lease.js';
import { inputGuard, raceNativeInput } from './input-common.js';

// Chrome on macOS runs these editing shortcuts from its app menu, which synthetic key events never
// reach, so the event must name the editor command. Elsewhere the key event runs them itself, and an
// added command would run twice.
const macCommands = new Map([
  ['Meta+KeyA', 'selectAll'],
  ['Meta+KeyC', 'copy'],
  ['Meta+KeyX', 'cut'],
  ['Meta+KeyV', 'paste'],
  ['Meta+KeyZ', 'undo'],
  ['Meta+Shift+KeyZ', 'redo'],
]);
function keyEvent(
  type,
  /** @type {{key: string, code: string, keyCode: number, text?: string}} */ { key, code, keyCode, text },
  modifiers,
) {
  return { type, key, code, windowsVirtualKeyCode: keyCode, modifiers, ...(type === 'keyDown' && { text }) };
}

function modifierKey(name) {
  const { code, keyCode } = modifierKeys.get(name);
  return { key: name, code, keyCode };
}

function pressEvents(press, mac) {
  const { entry, modifiers } = press;
  let mask = 0;
  const masks = modifiers.map((name) => (mask += modifierKeys.get(name).bit));
  const key = pressedKey(press);
  const command = mac && macCommands.get([...modifiers, entry.code].join('+'));
  const down = keyEvent(key.text === undefined ? 'rawKeyDown' : 'keyDown', key, mask);
  return [
    ...modifiers.map((name, index) => keyEvent('rawKeyDown', modifierKey(name), masks[index])),
    command ? { ...down, commands: [command] } : down,
    keyEvent('keyUp', key, mask),
    ...modifiers.map((name, index) => keyEvent('keyUp', modifierKey(name), masks[index - 1] ?? 0)).reverse(),
  ];
}

function trackKey(held, event) {
  if (event.type === 'keyUp') held.delete(event.code);
  else held.set(event.code, keyEvent('keyUp', { ...event, keyCode: event.windowsVirtualKeyCode }, 0));
}

async function sendQuietly(send, event) {
  try {
    await send('Input.dispatchKeyEvent', event);
  } catch {
    // The debugger may have detached or refused the release.
  }
}

function releaseHeld(held, send) {
  const releases = [...held.values()].reverse();
  held.clear();
  return Promise.all(releases.map((event) => sendQuietly(send, event)));
}

async function dispatchPress({ press, events }, { dispatch, verify }) {
  await verify?.(press);
  for (const [index, event] of events.entries()) {
    // A modifier's keydown handler can move focus before the main key goes down.
    if (index > 0 && index === press.modifiers.length) await verify?.(press);
    await dispatch(event);
  }
}

async function sendSequence({ send, sendApproved }, { sequence, repeat, guard, held, verify }) {
  let sent = false;
  let completedPresses = 0;
  function dispatch(event) {
    trackKey(held, event);
    const reply = sendApproved('Input.dispatchKeyEvent', event);
    sent = true;
    return reply;
  }
  try {
    for (const step of repeatSequence(sequence, repeat)) {
      await guard();
      await dispatchPress(step, { dispatch, verify });
      completedPresses++;
    }
  } catch (error) {
    if (!sent) throw error;
    return {
      dispatched: 'unknown',
      error: error.message,
      completedPresses,
      observed: 'Chrome may have received part of the key sequence. Inspect the page before retrying.',
    };
  } finally {
    // Release whatever is still down without waiting, so a stalled reply cannot hold the call open.
    void releaseHeld(held, send);
  }
  const presses = completedPresses === 1 ? 'key press' : `${completedPresses} key presses`;
  return { dispatched: true, observed: `Chrome received the approved ${presses}. Check the page for its result.` };
}

export async function pressKeys(api, { tabId, signal, check, keys, repeat, opening, verify }) {
  const presses = parseKeys(keys);
  const { os } = await api.runtime.getPlatformInfo();
  const sequence = presses.map((press) => ({ press, events: pressEvents(press, os === 'mac') }));
  const guard = inputGuard(signal, check);
  await guard();
  const held = new Map();
  // Aborting the lease can bypass the sequence's own release while Chrome owes a reply.
  const cleanup = ({ send }) => releaseHeld(held, send);
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    return raceNativeInput(
      session,
      (send, sendApproved) => sendSequence({ send, sendApproved }, { sequence, repeat, guard: guarded, held, verify }),
      {
        opening,
        input: 'keyboard',
        beforeClose: cleanup,
      },
    );
  });
}

function typedTextReceipt(completed, inserted) {
  const keyed = completed - inserted;
  const fallback = inserted ? ` and inserted ${inserted} without a key layout` : '';
  return {
    dispatched: true,
    typedCharacters: keyed,
    insertedCharacters: inserted,
    observed: `Chrome typed ${keyed} approved character${keyed === 1 ? '' : 's'} as key events${fallback}. Check the page for its result.`,
  };
}

async function sendEvents(events, dispatch) {
  for (const event of events) await dispatch(event);
}

async function sendTypedText({ send, sendApproved }, { steps, pacing, signal, guard, held, verify }) {
  let sent = false;
  let completed = 0;
  let inserted = 0;
  function dispatch(event) {
    trackKey(held, event);
    const reply = sendApproved('Input.dispatchKeyEvent', event);
    sent = true;
    return reply;
  }
  try {
    for (const [index, step] of steps.entries()) {
      await guard();
      await verify?.(step.press);
      if (step.insert === undefined) {
        await sendEvents(step.events, dispatch);
      } else {
        const reply = sendApproved('Input.insertText', { text: step.insert });
        sent = true;
        await reply;
        inserted++;
      }
      completed++;
      if (pacing && index + 1 < steps.length) await pause(pacing, signal);
    }
  } catch (error) {
    if (!sent) throw error;
    return {
      dispatched: 'unknown',
      error: error.message,
      completedCharacters: completed,
      observed: 'Chrome may have received part of the typed text. Inspect the page before retrying.',
    };
  } finally {
    // Release whatever is still down without waiting, so a stalled reply cannot hold the call open.
    void releaseHeld(held, send);
  }
  return typedTextReceipt(completed, inserted);
}

export async function typeText(api, { tabId, signal, check, text, pacing, opening, verify }) {
  const steps = textSteps(text).map((step) =>
    step.insert === undefined ? { press: step.press, events: pressEvents(step.press) } : step,
  );
  const guard = inputGuard(signal, check);
  await guard();
  const held = new Map();
  // Aborting the lease can bypass the sequence's own release while Chrome owes a reply.
  const cleanup = ({ send }) => releaseHeld(held, send);
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      session.check();
    };
    return raceNativeInput(
      session,
      (send, sendApproved) =>
        sendTypedText({ send, sendApproved }, { steps, pacing, signal, guard: guarded, held, verify }),
      { opening, input: 'text', beforeClose: cleanup },
    );
  });
}

export async function insertText(api, { tabId, signal, check, text, opening, verify }) {
  const guard = inputGuard(signal, check);
  await guard();
  return withDebugger(api, { tabId, signal, kind: 'operation' }, (session) =>
    raceNativeInput(
      session,
      async (send, sendApproved) => {
        session.check();
        await guard();
        await verify?.();
        await sendApproved('Input.insertText', { text });
        return {
          dispatched: true,
          observed: 'Chrome inserted the approved text at the focus. Check the page for its result.',
        };
      },
      { opening, input: 'text' },
    ),
  );
}
