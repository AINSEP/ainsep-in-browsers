import { bindScreenshot } from '../core/panel/panel-tab-tools.js';
import { startPanel } from '../core/panel/panel-core.js';
import { createChromePorts } from './ports.js';
import { bindVisualPanel } from './visual/visual-panel.js';

const api = globalThis.browser ?? globalThis.chrome;
startPanel(createChromePorts(api), {
  window,
  installCommand: `node src/companion/ainsep.mjs install ${api.runtime.id ?? 'YOUR_EXTENSION_ID'}`,
  bindVisualPanel: (options) => bindVisualPanel({ ...options, document }),
  bindScreenshot: (options) => bindScreenshot({ ...options, document }),
});
