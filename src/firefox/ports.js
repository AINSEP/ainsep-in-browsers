import { setStorePages } from '../core/urls.js';
import { capabilityProfile } from '../protocol/capabilities.js';
import { createWebExtensionPorts } from '../webext/ports.js';
import { collectDiagnostics } from './diagnostics.js';
import { createFirefoxCapture } from './capture.js';
import { createFirefoxExports } from './exports.js';
import { createPageActivity } from './page-activity.js';
import { runRequestedScript } from './run-script.js';
import { createSyntheticInput } from './interactions.js';
import { createFirefoxModelRequests } from './model-request.js';

function firefoxFrames(frames) {
  return frames
    ?.filter((entry) => typeof entry.documentId === 'string')
    .map((entry) => ({ ...entry, documentLifecycle: entry.documentLifecycle ?? 'active' }));
}

function firefoxTabIcon(tab) {
  // Firefox's favicon loader supplies the tab's image data. Skip remote URLs that could cause another request.
  const icon = tab?.favIconUrl;
  return icon?.startsWith('data:image/') ? icon : undefined;
}

function watchDeparture(api, tabId) {
  const navigation = [
    api.webNavigation.onBeforeNavigate,
    api.webNavigation.onHistoryStateUpdated,
    api.webNavigation.onReferenceFragmentUpdated,
  ];
  const { promise: observed, resolve } = /** @type {PromiseWithResolvers<void>} */ (Promise.withResolvers());
  const removed = (id) => {
    if (id === tabId) resolve();
  };
  const leaving = ({ tabId: id, frameId }) => {
    if (frameId === 0) removed(id);
  };
  // Firefox reports navigation after beforeunload permits it, but exposes no prompt event to extensions.
  navigation.forEach((event) => event.addListener(leaving));
  api.tabs.onRemoved.addListener(removed);
  return {
    observed,
    close() {
      navigation.forEach((event) => event.removeListener(leaving));
      api.tabs.onRemoved.removeListener(removed);
    },
  };
}

// Firefox has no debugger API. Scripts run in the page's main world, and the log uses webRequest and a console hook.
function createDevtools(api, { frames: getFrames, evaluateElement }) {
  const activity = createPageActivity(api, { routeNavigation: true });
  return {
    evaluateElement,
    evaluate: (target) => runRequestedScript(api, { ...target, getFrames }),
    startLog: (target) => activity.start({ ...target, getFrames }),
    readLog: activity.read,
    consoleFeed: activity.consoleFeed,
    networkRecords: activity.networkRecords,
    openNetworkRoutes: activity.openNetworkRoutes,
    networkRoutes: activity.networkRoutes,
    stopLog: activity.stop,
    tracking: activity.tracking,
    navigationCommitted: activity.navigationCommitted,
  };
}

export function createFirefoxPorts(api, options = {}) {
  const capabilities = capabilityProfile('firefox');
  setStorePages(capabilities.storePages);
  const { captureDiff, ...shared } = createWebExtensionPorts(api, {
    panelPath: 'platform/panel.html',
    mapFrames: firefoxFrames,
    firefoxContainers: true,
    nativeError: (port) => port.error?.message,
    indexedDB: options.indexedDB,
    openAlertPanel: () => api.sidebarAction.open(),
  });
  let files;
  return {
    ...shared,
    browser: {
      ...shared.browser,
      pdfCrypto: options.pdfCrypto,
      tabIcon: firefoxTabIcon,
      watchDeparture: (tabId) => watchDeparture(api, tabId),
    },
    label: 'AINSEP in Firefox',
    capabilities,
    ui: {
      ...shared.ui,
      openSidebar: () => api.sidebarAction.open().catch(() => {}),
      installActionBehavior() {
        api.action.onClicked.addListener(() => {
          void api.sidebarAction.open().catch(() => {});
        });
      },
    },
    get files() {
      return (files ??= createFirefoxExports(api, { ...options, getFrames: shared.browser.frames }));
    },
    // The background page has the clipboard permissions, so it needs no focus or user gesture.
    clipboard: {
      read: () => options.clipboard.readText(),
      write: (text) => options.clipboard.writeText(text),
    },
    requestModel: createFirefoxModelRequests(api.runtime),
    devtools: createDevtools(api, shared.browser),
    diagnostics: (scope) => collectDiagnostics(api, { ...scope, getFrames: shared.browser.frames }),
    nativeInput: createSyntheticInput(api),
    capture: { ...captureDiff, ...createFirefoxCapture(api) },
  };
}
