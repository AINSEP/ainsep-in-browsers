import { startBackground } from '../core/background.js';
import { createFirefoxPorts } from './ports.js';

startBackground(createFirefoxPorts(globalThis.browser ?? globalThis.chrome));
