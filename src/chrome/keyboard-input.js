import { modifierKeys, pacedSteps, parseKeys, pressedKey, repeatSequence, textSteps } from '../webext/key-presses.js';
import { withDebugger } from './debugger-lease.js';
import { hiddenPageInput } from './hidden-page.js';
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

// Runs each step behind the guard. A failure before any input rejects, and a later one reports the finished steps.
async function sendSteps({ send, sendApproved, guard, held }, steps, runStep) {
  let sent = false;
  let completed = 0;
  function approved(method, params) {
    const reply = sendApproved(method, params);
    sent = true;
    return reply;
  }
  function dispatch(event) {
    trackKey(held, event);
    return approved('Input.dispatchKeyEvent', event);
  }
  try {
    for await (const step of steps) {
      await guard();
      await runStep(step, { dispatch, approved });
      completed++;
    }
    return { completed };
  } catch (error) {
    if (!sent) throw error;
    return { completed, error };
  } finally {
    // Release whatever is still down without waiting, so a stalled reply cannot hold the call open.
    void releaseHeld(held, send);
  }
}

async function withKeyboard(api, /** @type {Record<string, any>} */ { tabId, signal, check, opening, input }, run) {
  const guard = inputGuard(signal, check);
  await guard();
  const held = new Map();
  const hiddenPage = hiddenPageInput(api, tabId);
  // Aborting the lease can bypass the sequence's own release while Chrome owes a reply.
  const release = ({ send }) => releaseHeld(held, send);
  const cleanup = (lease) => Promise.all([release(lease), hiddenPage.restore(lease)]);
  return withDebugger(api, { tabId, signal, kind: 'operation', cleanup }, (session) => {
    const guarded = async () => {
      session.check();
      await guard();
      // Focus emulation can move the active element, so prepare before each step verifies its target.
      await hiddenPage.prepare(session.send);
      session.check();
    };
    return raceNativeInput(session, (send, sendApproved) => run({ send, sendApproved, guard: guarded, held }), {
      opening,
      input,
      beforeClose: release,
    });
  });
}

export async function pressKeys(api, { keys, repeat, verify, pressed, ...options }) {
  const presses = parseKeys(keys);
  const { os } = await api.runtime.getPlatformInfo();
  const sequence = presses.map((press) => ({ press, events: pressEvents(press, os === 'mac') }));
  return withKeyboard(api, { ...options, input: 'keyboard' }, async (session) => {
    const steps = repeatSequence(sequence, repeat);
    const { completed, error } = await sendSteps(session, steps, async (step, { dispatch }) => {
      await dispatchPress(step, { dispatch, verify });
      pressed?.();
    });
    if (error) {
      return {
        dispatched: 'unknown',
        error: error.message,
        completedPresses: completed,
        observed: 'Chrome may have received part of the key sequence. Inspect the page before retrying.',
      };
    }
    const received = completed === 1 ? 'key press' : `${completed} key presses`;
    return { dispatched: true, observed: `Chrome received the ${received}. Check the page for its result.` };
  });
}

export async function typeText(api, { text, pacing, verify, ...options }) {
  return withKeyboard(api, { ...options, input: 'text' }, async (session) => {
    let inserted = 0;
    const steps = pacedSteps(textSteps(text), pacing, options.signal);
    const { completed, error } = await sendSteps(session, steps, async ({ press, insert }, { dispatch, approved }) => {
      if (press) return dispatchPress({ press, events: pressEvents(press) }, { dispatch, verify });
      await verify?.();
      await approved('Input.insertText', { text: insert });
      inserted++;
    });
    if (error) {
      return {
        dispatched: 'unknown',
        error: error.message,
        completedCharacters: completed,
        observed: 'Chrome may have received part of the typed text. Inspect the page before retrying.',
      };
    }
    const typed = completed - inserted;
    // Chrome acknowledges commands even when it drops input. These counts describe dispatch.
    return {
      dispatched: true,
      typedCharacters: typed,
      insertedCharacters: inserted,
      observed: 'Chrome acknowledged the keyboard commands. Check the page to confirm the text arrived.',
    };
  });
}

export async function insertText(api, { text, verify, ...options }) {
  return withKeyboard(api, { ...options, input: 'text' }, async ({ guard, sendApproved }) => {
    await guard();
    await verify?.();
    await sendApproved('Input.insertText', { text });
    return {
      dispatched: true,
      observed: 'Chrome acknowledged the text insertion request. Check the page to confirm the text arrived.',
    };
  });
}

const pointerKeyNames = { shift: 'Shift', ctrl: 'Control', meta: 'Meta', alt: 'Alt' };

export function pointerModifierMask(modifiers = []) {
  return modifiers.reduce((mask, name) => mask | modifierKeys.get(pointerKeyNames[name]).bit, 0);
}
