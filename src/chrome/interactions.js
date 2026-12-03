import { withDebugger } from './debugger-lease.js';

const motionSteps = 8;
const maxViewportCoordinate = 16_384;
const maxTargetMovement = 2;
const keyCodes = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32, PageUp: 33, PageDown: 34, End: 35,
  Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
};
const shiftKeys = ['Tab', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];

function keyEvent(code, virtualKey, { shift = false, key = code, text, release = false } = {}) {
  return { type: release ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
    code, key, modifiers: shift ? 8 : 0, windowsVirtualKeyCode: virtualKey, ...(text !== undefined && { text }) };
}

function validPoint(point) {
  return point && [point.x, point.y].every((value) => Number.isFinite(value) && value >= 0 && value <= maxViewportCoordinate);
}

function distance(first, second) {
  return Math.hypot(second.x - first.x, second.y - first.y);
}

export function createInteractionDriver(api) {
  return {
    async keyboard({ tabId, signal, check, prepare, verify, key, shift = false, opening }) {
      if (!Object.hasOwn(keyCodes, key) || (shift && !shiftKeys.includes(key))) throw new Error('Choose a supported native key.');
      const virtualKey = keyCodes[key];
      const keyName = key === 'Space' ? ' ' : key;
      const text = key === 'Space' ? ' ' : key === 'Enter' ? '\r' : undefined;
      const guard = async () => {
        signal?.throwIfAborted();
        await check();
        signal?.throwIfAborted();
      };
      await guard();
      return withDebugger(api, { tabId, signal }, async ({ send }) => {
        await guard();
        await prepare();
        await guard();
        const dispatch = (event) => send('Input.dispatchKeyEvent', event);
        let started = false;
        let modifierDown = false;
        try {
          await verify();
          signal?.throwIfAborted();
          if (shift) {
            modifierDown = true;
            await dispatch(keyEvent('ShiftLeft', 16, { shift: true, key: 'Shift' }));
            await guard();
            await verify();
          }
          signal?.throwIfAborted();
          started = true;
          const down = dispatch(keyEvent(key, virtualKey, { shift, key: keyName, text }));
          if (opening) {
            const dialogOpened = await Promise.race([down.then(() => false), opening.result.then(() => true)]);
            if (dialogOpened) return { dispatched: 'queued', requiresDialog: true, observed: 'A JavaScript dialog opened during keyboard input. Handle it before continuing.' };
          } else await down;
          await guard();
          if (key !== 'Tab') await verify();
          signal?.throwIfAborted();
          await dispatch(keyEvent(key, virtualKey, { shift, key: keyName, release: true }));
          return { dispatched: true, observed: 'Chrome received the approved key press. Check the page for its resulting state.' };
        } catch (error) {
          if (!started) throw error;
          return { dispatched: 'unknown', observed: 'Chrome may have received the key press. Inspect the page before retrying.' };
        } finally {
          if (modifierDown) {
            // A keyup clears Shift in the original document after the approved sequence.
            try {
              await guard();
              if (key !== 'Tab') await verify();
              await dispatch(keyEvent('ShiftLeft', 16, { key: 'Shift', release: true }));
            } catch {}
          }
        }
      });
    },

    async pointer({ tabId, signal, check, start, end, gesture, approve, checkMotion }) {
      if (gesture !== undefined && (end || !['click', 'double', 'right'].includes(gesture))) {
        throw new Error('Choose a supported click gesture without a drag destination.');
      }

      async function guard() {
        signal?.throwIfAborted();
        await check();
        signal?.throwIfAborted();
      }

      async function resolvePoint(resolve, reveal = false) {
        await guard();
        const point = await resolve(reveal);
        if (!validPoint(point)) throw new Error('The pointer target is outside the supported viewport.');
        await guard();
        return point;
      }

      let pressed = false;
      let cancelling;
      function cancelDrag({ target }) {
        // A stale target or cancelled session must end an active drag without sending a drop.
        if (pressed) cancelling ??= api.debugger.sendCommand(target, 'Input.cancelDragging').catch(() => {});
        return cancelling;
      }

      await guard();
      return withDebugger(api, { tabId, signal, beforeAbort: end ? cancelDrag : undefined }, async (session) => {
        const { target, send } = session;
        function mouse(type, point, { button = 'none', buttons = 0, clickCount = 0 } = {}) {
          return send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button, buttons, clickCount });
        }

        if (approve) {
          // Let the Chrome debugger banner settle before comparing the captured viewport.
          await new Promise((resolve) => setTimeout(resolve, 200));
          const first = await resolvePoint(start);
          const second = end && await resolvePoint(end);
          await approve({ start: first, end: second, session });
        }
        if (end) await resolvePoint(end, true);
        await resolvePoint(start, true);
        if (end) await resolvePoint(end);
        const initial = await resolvePoint(start);
        await mouse('mouseMoved', initial);
        if (gesture) {
          const button = gesture === 'right' ? 'right' : 'left';
          const buttons = gesture === 'right' ? 2 : 1;
          const count = gesture === 'double' ? 2 : 1;
          const name = { click: 'click', double: 'double-click', right: 'right-click' }[gesture];
          let firstPoint;
          let started = false;
          let completed = 0;
          try {
            for (let clickCount = 1; clickCount <= count; clickCount++) {
              const from = await resolvePoint(start);
              firstPoint ??= from;
              if (distance(firstPoint, from) > maxTargetMovement) throw new Error('The target moved during the click sequence.');
              started = true;
              await mouse('mousePressed', from, { button, buttons, clickCount });
              const to = await resolvePoint(start);
              if (distance(from, to) > maxTargetMovement) throw new Error('The target moved before the button could be released.');
              await mouse('mouseReleased', to, { button, clickCount });
              completed++;
            }
          } catch (error) {
            if (!started || signal?.aborted) throw error;
            const receipt = completed ? 'Chrome received the first click.' : 'Chrome may have received a button press.';
            throw new Error(`${receipt} ${error.message} Inspect the page before retrying.`, { cause: error });
          }
          return { dispatched: true, observed: `Chrome received the approved ${name}. Check the page for its resulting state.` };
        }
        if (!end) {
          await guard();
          return { dispatched: true, observed: 'Chrome received a hover at the approved target.' };
        }

        const from = await resolvePoint(start);
        const to = await resolvePoint(end);
        if (distance(from, to) < 10) throw new Error('Choose a drag source and destination at different positions.');
        await guard();

        try {
          pressed = true;
          await mouse('mousePressed', from, { button: 'left', buttons: 1, clickCount: 1 });
          for (let step = 1; step < motionSteps; step++) {
            await guard();
            await checkMotion?.();
            signal?.throwIfAborted();
            await mouse('mouseMoved', {
              x: from.x + (to.x - from.x) * step / motionSteps,
              y: from.y + (to.y - from.y) * step / motionSteps,
            }, { button: 'left', buttons: 1 });
          }

          const arrival = await resolvePoint(end);
          await mouse('mouseMoved', arrival, { button: 'left', buttons: 1 });
          const final = await resolvePoint(end);
          if (distance(arrival, final) > maxTargetMovement) throw new Error('The destination moved during the drag.');
          await guard();
          await mouse('mouseReleased', final, { button: 'left', clickCount: 1 });
          pressed = false;
          return { dispatched: true, observed: 'Chrome received the drag and release. Check the page for its resulting state.' };
        } finally {
          await cancelDrag({ target });
        }
      });
    },
  };
}
