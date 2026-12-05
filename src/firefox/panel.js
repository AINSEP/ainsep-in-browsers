import { startPanel } from '../core/panel/panel-core.js';
import { createFirefoxPorts } from './ports.js';

startPanel(createFirefoxPorts(globalThis.browser ?? globalThis.chrome), {
  window,
  installCommand: 'node src/companion/ainsep.mjs install ainsep-in-firefox@ainsep.local --browser firefox',
});
