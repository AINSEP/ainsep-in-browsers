import { controlledWorker } from '../core/page/service-worker.js';
import { capabilityProfile } from '../protocol/capabilities.js';
import { injectDocument } from '../webext/browser.js';
import { createWebExtensionPorts } from '../webext/ports.js';
import { createChromeClipboard } from './clipboard.js';
import { captureTab, openTabCapture } from './capture.js';
import { openChromeTrace } from './performance-trace.js';
import { createChromeAuthenticators } from './virtual-authenticators.js';
import { createChromeEmulation } from './emulation.js';
import { collectDiagnostics } from './diagnostics.js';
import { createDialogTracker } from './dialogs.js';
import { evaluateInPage } from './evaluate.js';
import { createInteractionDriver } from './interactions.js';
import { createPageLog } from './page-log.js';
import { observeVisualPointer } from './visual/visual-pointer.js';
import { createVisualRecording } from './visual/visual-recording.js';
import { createOffscreenDocument } from './offscreen/document.js';
import { createChromeModelRequests } from './offscreen/model-request.js';
import { createRecordingFiles } from './visual/recording-files.js';
import { createChromeExports } from './exports.js';

function createDevtools(api, { frames: getFrames, pageOperation, evaluateElement }) {
  const readWorker = ({ tabId, documentId, origin }) =>
    injectDocument(api, tabId, { documentId, func: controlledWorker, operation: { origin } });
  const pageLog = createPageLog(api);
  return {
    siteTools: pageOperation,
    evaluateElement,
    evaluate: (target) => evaluateInPage(api, { ...target, getFrames }),
    startLog: (target) => pageLog.start({ ...target, getFrames, readWorker }),
    readLog: pageLog.read,
    consoleFeed: pageLog.consoleFeed,
    startWorkerLog: pageLog.startWorkerLog,
    openLogpoints: pageLog.openLogpoints,
    logpoints: pageLog.logpoints,
    networkRecords: pageLog.networkRecords,
    openNetworkRoutes: pageLog.openNetworkRoutes,
    networkRoutes: pageLog.networkRoutes,
    stopLog: pageLog.stop,
    tracking: pageLog.tracking,
    navigationCommitted: pageLog.navigationCommitted,
  };
}

function createChromeDeveloperPorts(api, browser) {
  return {
    emulation: createChromeEmulation(api),
    authenticators: createChromeAuthenticators(api),
    engineTrace: (scope) => openChromeTrace(api, scope),
    diagnostics: (scope) => collectDiagnostics(api, scope),
    devtools: createDevtools(api, browser),
  };
}

function chromeTabIcon(api, tab) {
  if (!tab?.favIconUrl || !tab.url) return undefined;
  const icon = new URL(api.runtime.getURL('_favicon/'));
  icon.searchParams.set('pageUrl', tab.url);
  // Match the sidebar's one-line tab control and the browser service's standard favicon size.
  icon.searchParams.set('size', '16');
  return icon.href;
}

export function createChromePorts(api, options = {}) {
  const { captureDiff, ...shared } = createWebExtensionPorts(api, {
    panelPath: 'platform/panel.html',
    nativeError: () => api.runtime.lastError?.message,
    indexedDB: options.indexedDB,
  });
  const { browser, ui } = shared;
  const capture = {
    ...captureDiff,
    screenshot: (target) => captureTab(api, target),
    open: (target) => openTabCapture(api, target),
  };
  const ensureOffscreen = createOffscreenDocument(api);
  let files;
  return {
    ...shared,
    browser: { ...browser, tabIcon: (tab) => chromeTabIcon(api, tab) },
    label: 'AINSEP in Chrome',
    capabilities: capabilityProfile('chrome'),
    ui: {
      ...ui,
      openSidebar: (windowId) => api.sidePanel.open({ windowId }).catch(() => {}),
      installActionBehavior: () => api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {}),
    },
    events: {
      ...shared.events,
      onTabDetached: (listen) => api.debugger?.onDetach.addListener(({ tabId }) => listen(tabId)),
    },
    get files() {
      return (files ??= createChromeExports(api, { ...options, getFrames: browser.frames, ensureOffscreen }));
    },
    clipboard: createChromeClipboard(api, ensureOffscreen),
    requestModel: createChromeModelRequests(api.runtime, ensureOffscreen),
    nativeInput: createInteractionDriver(api),
    capture,
    ...createChromeDeveloperPorts(api, browser),
    dialogs: (onChange, timers) => createDialogTracker(api, { ...timers, onChange }),
    recording: chromeRecording(api, { browser, ui, capture, ensureOffscreen }),
  };
}

function chromeRecording(api, { browser, ui, capture, ensureOffscreen }) {
  const observePointer = (tabId, documentId, operation) =>
    injectDocument(api, tabId, { documentId, func: observeVisualPointer, operation });
  const encode = createRecordingFiles(api, ensureOffscreen);
  return {
    observePointer,
    encode,
    create: (controller, onChange, timers) =>
      createVisualRecording({ browser, controller, ui, capture, observePointer, encode }, { ...timers, onChange }),
  };
}
