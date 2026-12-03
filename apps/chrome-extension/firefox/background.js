import { startBackground } from '../lib/background-core.js';
import { createFirefoxPorts } from './ports.js';

startBackground(createFirefoxPorts(globalThis.browser ?? globalThis.chrome));
