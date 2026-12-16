import { bindScreenshot } from '../core/panel/panel-tab-tools.js';
import { startPanel } from '../core/panel/panel-core.js';
import { firefoxAddonId } from '../protocol/targets.js';
import { createFirefoxPorts } from './ports.js';

startPanel(createFirefoxPorts(globalThis.browser ?? globalThis.chrome), {
  window,
  bindScreenshot: (options) => bindScreenshot({ ...options, document }),
  installCommand: `node src/companion/ainsep.mjs install ${firefoxAddonId} --browser firefox`,
});
