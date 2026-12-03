import { startBackground } from '../lib/background-core.js';
import { createChromeBrowser } from '../lib/chrome-browser.js';
import { createDialogTracker } from '../lib/dialogs.js';
import { createInteractionDriver } from '../lib/interactions.js';
import { createVisualRecording } from '../lib/visual-recording.js';

const api = globalThis.browser ?? globalThis.chrome;
startBackground({
  api,
  platform: 'chrome',
  panelPath: 'chrome/panel.html',
  makeBrowser: () => createChromeBrowser(api),
  makeDialogs: (onChange) => createDialogTracker(api, { onChange }),
  nativeInput: (dialogs) => ({ ...createInteractionDriver(api), dialogs }),
  makeVisual: (options) => createVisualRecording({ ...options, action: api.action }),
  bindDetach: (visual) =>
    api.debugger?.onDetach.addListener(({ tabId }) => {
      void visual.stopTab(tabId);
    }),
});
api.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
