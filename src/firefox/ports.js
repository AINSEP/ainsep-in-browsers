import { capabilityProfile } from '../protocol/capabilities.js';
import { createWebExtensionPorts } from '../webext/ports.js';
import { createFirefoxCapture } from './capture.js';
import { createFirefoxExports } from './exports.js';
import { createSyntheticInput } from './interactions.js';

function firefoxFrames(frames) {
  return frames
    ?.filter((entry) => typeof entry.documentId === 'string')
    .map((entry) => ({ ...entry, documentLifecycle: entry.documentLifecycle ?? 'active' }));
}

export function createFirefoxPorts(api, options = {}) {
  const shared = createWebExtensionPorts(api, {
    panelPath: 'platform/panel.html',
    mapFrames: firefoxFrames,
    nativeError: (port) => port.error?.message,
  });
  let files;
  return {
    ...shared,
    label: 'AINSEP in Firefox',
    capabilities: capabilityProfile('firefox'),
    ui: {
      ...shared.ui,
      installActionBehavior() {
        api.action.onClicked.addListener(() => {
          void api.sidebarAction.open().catch(() => {});
        });
      },
    },
    get files() {
      return (files ??= createFirefoxExports(api, { ...options, getFrames: shared.browser.frames }));
    },
    nativeInput: createSyntheticInput(api),
    capture: createFirefoxCapture(api),
  };
}
