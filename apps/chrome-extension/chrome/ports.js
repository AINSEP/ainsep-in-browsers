import { capabilityProfile } from '../protocol/capabilities.js';
import { injectDocument } from '../webext/browser.js';
import { createWebExtensionPorts } from '../webext/ports.js';
import { captureTab, openTabCapture } from '../lib/capture.js';
import { collectDiagnostics } from '../lib/diagnostics.js';
import { createDialogTracker } from '../lib/dialogs.js';
import { createInteractionDriver } from '../lib/interactions.js';
import { observeVisualPointer } from '../lib/visual-pointer.js';
import { createVisualRecording } from '../lib/visual-recording.js';
import { createChromeExports } from './exports.js';

export function createChromePorts(api, options = {}) {
  const shared = createWebExtensionPorts(api, {
    panelPath: 'chrome/panel.html',
    nativeError: () => api.runtime.lastError?.message,
  });
  const { browser, ui } = shared;
  const capture = {
    screenshot: (target) => captureTab(api, target),
    open: (target) => openTabCapture(api, target),
  };
  const observePointer = (tabId, documentId, operation) =>
    injectDocument(api, tabId, documentId, observeVisualPointer, operation);
  let files;
  return {
    ...shared,
    label: 'AINSEP in Chrome',
    capabilities: capabilityProfile('chrome'),
    ui: {
      ...ui,
      installActionBehavior: () => api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}),
    },
    events: {
      ...shared.events,
      onTabDetached: (listen) => api.debugger?.onDetach.addListener(({ tabId }) => listen(tabId)),
    },
    get files() {
      return (files ??= createChromeExports(api, { ...options, getFrames: browser.frames }));
    },
    nativeInput: createInteractionDriver(api),
    capture,
    diagnostics: (scope) => collectDiagnostics(api, scope),
    dialogs: (onChange, timers) => createDialogTracker(api, { ...timers, onChange }),
    recording: {
      observePointer,
      create: (controller, onChange, timers) =>
        createVisualRecording(
          { browser, controller, ui, capture, observePointer },
          {
            ...timers,
            onChange,
          },
        ),
    },
  };
}
