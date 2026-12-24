import { pageHidden } from '../core/page/visibility.js';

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
  // Detaching ends the emulation. Another lease can keep the debugger attached, so turn it off for that lease.
  function restore({ send, shared }) {
    return emulated && shared ? send('Emulation.setFocusEmulationEnabled', { enabled: false }) : undefined;
  }
  return { prepare, restore };
}
