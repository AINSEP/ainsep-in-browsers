import { createBrowser, injectDocument } from './browser.js';
import { captureTab, openTabCapture } from './capture.js';
import { createChromeExports } from './chrome-exports.js';
import { collectDiagnostics } from './diagnostics.js';
import { observeVisualPointer } from './visual-pointer.js';

export function createChromeBrowser(api) {
  const browser = createBrowser(api);
  return {
    ...browser,
    ...createChromeExports(api, { getFrames: browser.frames }),
    capture: (target) => captureTab(api, target),
    openCapture: (target) => openTabCapture(api, target),
    diagnostics: (scope) => collectDiagnostics(api, scope),
    visualPointer: (tabId, documentId, operation) =>
      injectDocument(api, tabId, documentId, observeVisualPointer, operation),
  };
}
