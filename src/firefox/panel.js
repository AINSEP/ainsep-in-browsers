import { startPanel } from '../core/panel/panel-core.js';
import { createFirefoxPorts } from './ports.js';

startPanel(createFirefoxPorts(globalThis.browser ?? globalThis.chrome), {
  window,
});
