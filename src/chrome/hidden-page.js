import { pageHidden, scrollEnded, watchScroll } from '../core/page/visibility.js';

// A page that was hidden for a while can take longer than a few drawings to start scrolling. This limit is for a wheel
// that scrolls nothing here, for example at the end of the page or over an embedded frame.
const scrollLimitMs = 2000;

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
  async function runInHiddenPage(func, args = []) {
    if (!emulated) return;
    try {
      await api.scripting.executeScript({ target: { tabId }, func, args });
    } catch {
      // The input does not depend on this script, and the page can go away at any point.
    }
  }
  // Chrome answers a wheel before it scrolls, and the page learns its new position at a later drawing. A page that stops
  // drawing first keeps its old position, so wait until the page itself reports the end of the scroll.
  const expectScroll = () => runInHiddenPage(watchScroll);
  const settle = () => runInHiddenPage(scrollEnded, [scrollLimitMs]);
  // Detaching ends the emulation. Another lease can keep the debugger attached, so turn it off for that lease.
  function restore({ send, shared }) {
    return emulated && shared ? send('Emulation.setFocusEmulationEnabled', { enabled: false }) : undefined;
  }
  return { prepare, expectScroll, settle, restore };
}
