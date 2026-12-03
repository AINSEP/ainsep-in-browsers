import { startBackground } from '../lib/background-core.js';
import { createFirefoxBrowser } from './browser.js';

const api = globalThis.browser ?? globalThis.chrome;
startBackground({
  api,
  platform: 'firefox',
  panelPath: 'firefox/panel.html',
  makeBrowser: () => createFirefoxBrowser(api),
});
api.action.onClicked.addListener(() => {
  void api.sidebarAction.open().catch(() => {});
});
