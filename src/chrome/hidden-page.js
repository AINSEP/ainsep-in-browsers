import { keepDrawing, pageHidden } from '../core/page/visibility.js';

// Chrome answers a wheel before it scrolls. In a minimized window the scroll came after the next drawing, but within 300 ms.
const scrollMs = 300;
// An emulated page draws many times a second, so a longer wait means that it does not draw at all.
const drawLimitMs = 1000;

async function isHidden(api, tabId) {
  try {
    const [entry] = await api.scripting.executeScript({ target: { tabId }, func: pageHidden });
    return entry?.result === true;
  } catch {
    // Without an answer, send the input as usual. Chrome reports a page it cannot reach.
    return false;
  }
}

// Chrome never answers mouse input for a hidden page, because the page draws no frames. Focus emulation makes the
// page draw. It is limited to hidden pages because it also sends focus and blur events, which can close open menus.
export function hiddenPageInput(api, tabId) {
  let emulated = false;
  async function prepare(send) {
    if (!(await isHidden(api, tabId))) return;
    emulated = true;
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  }
  // Chrome scrolls outside the page's own thread, and the page learns its new position at a later drawing. A page that
  // stops drawing first keeps its old position.
  async function settle() {
    if (!emulated) return;
    try {
      await api.scripting.executeScript({ target: { tabId }, func: keepDrawing, args: [scrollMs, drawLimitMs] });
    } catch {
      // The scroll was sent, even if the page has gone since.
    }
  }
  // Detaching ends the emulation. Another lease can keep the debugger attached, so turn it off for that lease.
  function restore({ send, shared }) {
    return emulated && shared ? send('Emulation.setFocusEmulationEnabled', { enabled: false }) : undefined;
  }
  return { prepare, settle, restore };
}
